import { cos, sin } from './trig'
import type { Pt } from '../geom'
import { ExactLayout, compactPlacements } from './compact'
import { DEFAULT_LEFTOVER_RULES, measureSheet, nestLeftover, pieceScore, sharedCutLength } from './leftover'
import type { LeftoverPiece, LeftoverRules, PlacedAt, SheetMeasure } from './leftover'
import type { Leftover } from './leftover'
import { BitGrid, PX_EPS, bandMask, collide, dilate, longestRun, nextRoom, orInto, overlapCount, rasterize, snapPx } from './raster'

export interface NestPart {
  id: number
  rings: Pt[][]
  opens: Pt[][]
  width: number
  height: number
  area: number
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
   * parts drawn askew (see partOrientations). Default false. */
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
   * counts only in part (see LeftoverRules.minWidth). Default 0.1.
   */
  minOffcutWidth?: number
  /**
   * How leftover pieces compare: 'larger' (default) = fewer, larger pieces,
   * even at some loss in total; 'total' = the most leftover in total;
   * 'balanced' = in between. (LeftoverRules.exponent 1.5 / 1 / 1.25.)
   */
  offcuts?: 'larger' | 'balanced' | 'total'
  /**
   * With gap 0, what decides between layouts that place the same parts on the
   * same stock: 'shared' (default) = the most shared cut line first, then the
   * most reusable leftover; 'leftover' = the other way round. With a gap,
   * nothing is shared and only the leftover counts.
   */
  prefer?: 'shared' | 'leftover'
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

export interface NestResult {
  placements: Placement[]
  sheets: SheetInfo[]
  sheetW: number
  sheetH: number | null
  resolution: number
  utilization: number
  /** Part ids that could not be placed at all (too big for the sheet). */
  failures: number[]
  /** The free stock worth keeping (see leftover.ts), windows in parts included. */
  leftover: Leftover
  /** Gap 0: total length of cut line parts share; null with a gap. */
  sharedCut: number | null
}

interface Mask {
  /** Handle: position in NestContext.masks. */
  index: number
  grid: BitGrid
  w: number
  h: number
  /** Exact extent in pixels (w and h are these rounded up). */
  wPx: number
  hPx: number
  offX: number
  offY: number
  wU: number
  hU: number
  theta: number
  mirror: boolean
  dilated: BitGrid | null
  /** findFit() row band height and the matching bandMask() of `grid`. */
  st: number
  band: BitGrid
  /** Mask dilated by gap+1 px: the "contact zone" stamped into Sheet.occC. */
  dilatedC: BitGrid | null
  /** The mask row with the longest unbroken stretch of cells, and that length
   * (see Sheet.freeRun). */
  keyRow: number
  keyCol: number
  keyRun: number
  /** A few more rows spread over the mask's height, as (row, longest stretch)
   * pairs: each of them has to find room as well. */
  probes: number[]
  /** The same for the band mask: its row with the longest stretch, where that
   * stretch starts, and its length (0 if the band mask is empty). */
  bandRow: number
  bandCol: number
  bandRun: number
}

interface Sheet {
  occ: BitGrid
  /** Contact zones (stamps dilated one px past the gap, plus sheet edges). */
  occC: BitGrid
  /** Rows of occC whose edge columns have been marked so far. */
  contactRows: number
  /** First empty nest-space row (px): all rows >= topNest are guaranteed free. */
  topNest: number
  /** Last findFit() result per mask. Occupancy only grows within a pass, so a
   * mask's lowest-left fit never moves down or left: later scans resume here,
   * and a null (no room under the height limit) stays null. */
  fits: Map<Mask, { x: number; y: number } | null>
  /** The same for searches that may overhang the sheet's far edges (see OVERHANG). */
  fitsOver: Map<Mask, { x: number; y: number } | null>
  /** Last fit per mask under a cap on x and y (findFit's `cap`), with that cap. */
  fitsCap: Map<Mask, { capX: number; capY: number; pos: { x: number; y: number } | null }>[]
  /** Pixel extent of everything stamped so far. */
  usedW: number
  usedH: number
  /** Per pixel row / column: the first and one-past-last cell any stamped
   * part's box covers (hi 0 = nothing there). See spanGrowth(). */
  rowLo: number[]
  rowHi: number[]
  colLo: number[]
  colHi: number[]
  /** Fill passes: the occupancy grid with, in every row, everything outside
   * [rowLo, rowHi) marked occupied too. A fit on it lies in a window or gap
   * of the nest, never in the slack beside it. Kept up to date by stamp(). */
  hull: BitGrid | null
  /** Per occupancy row that a stamp has touched: its longest unbroken free
   * stretch (untouched rows are free throughout). A mask fits nowhere in a row
   * where its own longest stretch (Mask.keyRun) finds no room, so findFit()
   * skips such rows without looking. */
  freeRun: number[]
}

/**
 * How many pixels past the sheet's far edges a settle pass may look for a
 * position. A part found there does not fit yet, but sliding it against its
 * neighbours' exact outlines takes back the slack the grid put between them —
 * up to a pixel or two — and the driver keeps it only if it then fits exactly.
 * Without this, a row that fills the sheet with less than that to spare would
 * still come out one part short.
 */
export const OVERHANG = 2

/** Most grid cells along either side of the sheet (see createNestContext). */
export const MAX_GRID = 8000

export type ProgressFn = (done: number, total: number) => void

/** Empty bbox space inside a part (pockets, concavities, holes) other parts could nest into. */
function voidArea(p: NestPart): number {
  return Math.max(0, p.width * p.height - p.area)
}

/**
 * Position-selection policy for a placement pass. 'bl' is classic bottom-left.
 * 'contact' prefers the orientation whose fit touches the most existing material
 * or sheet edge ("touching perimeter"), which snugs parts into pockets and
 * corners instead of starting fresh columns.
 */
type Policy = 'bl' | 'contact'

/** One greedy placement pass: an instance order (indices into ctx.instances),
 * a position policy, and optionally a per-instance target sheet. Plain data so
 * specs can be shipped to workers. */
export interface PassSpec {
  order: number[]
  policy: Policy
  /** Target sheet for each order entry (balanced distribution); fallback is any sheet. */
  assign?: number[]
  /**
   * Slide each part into its exact position as soon as it is placed, instead
   * of once at the end of the pass. Rounding to the grid then cannot add up
   * across a row or column until one part fewer fits; the price is that a part
   * pressed exactly against its neighbour leaves no slack for the grid search
   * to drop a mating part over it. Which wins depends on the job, so both
   * kinds of pass are run.
   */
  settle?: boolean
  /**
   * Prefer a position inside what the sheet already uses (a window in a frame,
   * a gap beside a shorter part) over one that makes the nest's bounding box
   * bigger, even when the latter is lower. Keeps the offcut in one piece, but
   * parts dropped into a frame's window can be in the way of a mating part, so
   * this too is one kind of pass among several.
   */
  fill?: boolean
  /**
   * With `fill`: also consider the lowest position that makes the nest taller
   * but no wider, so a big part stacks squarely on the one below where the
   * lowest spot is beside it or staggered. Keeps the offcut beside the nest
   * wide; sometimes costs height that was needed.
   */
  stack?: boolean
}

/** Serializable outcome of one pass — enough to compare passes and to build
 * the final NestResult from the winner. */
export interface PassResult {
  placements: Placement[]
  sheets: SheetInfo[]
  placedArea: number
  stockArea: number
  /** Sum of per-sheet used bounding areas — lower = more compact nests, bigger offcuts. */
  usedArea: number
  /** Leftover.score of the layout: the reusable free stock (leftover.ts). */
  leftoverScore: number
  /** Gap 0: total length of cut line the parts share (as a multiple of the
   * stock's short side); 0 with a gap. */
  sharedCut: number
  /** NestOptions.prefer === 'shared' and gap 0: sharedCut decides before leftoverScore. */
  sharedFirst: boolean
  failures: number[]
  /**
   * Fixed-size sheets: how far the parts' boxes reach across each row plus up
   * each column, summed (in SPAN_STEPS-ths of the sheet). Lower = the nest
   * keeps to itself, e.g. small parts sit in a frame's window and not in the
   * slack beside the frame. 0 otherwise.
   */
  spanArea: number
  /** PassSpec.settle of the pass that produced this. */
  settle: boolean
  /** PassSpec.fill of the pass that produced this. */
  fill: boolean
  /** PassSpec.stack of the pass that produced this. */
  stack: boolean
}

/**
 * Switches for placement ideas that are being evaluated against the benchmark
 * (bench/run.ts). Off by default; one that proves itself becomes the normal
 * behaviour (in both engines) and loses its switch. Only the TypeScript engine
 * reads them: run the benchmark with --engine ts.
 */
export interface Experiments {
  // Add a switch here, read it via ctx.experiments, and run
  // `npm run bench -- --exp <name>` to compare against the saved baseline.
  [name: string]: boolean | undefined
}

/**
 * Everything a pass needs, derived deterministically from (parts, opts): sizing,
 * resolution, the sorted instance list, candidate orders and the (lazy) mask
 * cache. Workers build their own identical context once and then run any number
 * of PassSpecs against it, so runPassSpec(ctx, spec) yields the same result on
 * every thread and passes can be compared purely by spec order.
 */
export interface NestContext {
  opts: NestOptions
  experiments: Experiments
  rotations: number[]
  mirrors: boolean[]
  margin: number
  sheetW: number
  sheetH: number | null
  innerWU: number
  innerHU: number | null
  res: number
  scale: number
  /** Grid columns covering the usable width (the last one may be partial). */
  innerW: number
  /** Exact usable width / height in pixels. */
  innerWPx: number
  innerHPx: number | null
  gapPx: number
  pad: number
  padC: number
  totalArea: number
  /** Placement instances (one entry per copy), biggest first. */
  instances: NestPart[]
  /** Candidate placement orders as indices into `instances`. */
  orders: number[][]
  /** Instances that are mostly empty inside (frames, channels) and the rest,
   * both biggest first; both empty when nothing could nest into anything. */
  containers: number[]
  fillers: number[]
  maskCache: Map<string, Mask | null>
  /** The distinct masks built so far for each part id (see getMask). */
  partMasks: Map<number, Mask[]>
  /** Every mask in use, by Mask.index. */
  masks: Mask[]
  /** Each part's own list of orientations, in degrees (see partOrientations). */
  partRotations: Map<number, number[]>
}

/** Build the shared per-nest context; null when there is nothing to place. */
export function createNestContext(parts: NestPart[], opts: NestOptions, experiments: Experiments = {}): NestContext | null {
  const usable = parts.filter((p) => p.count > 0 && (p.rings.length > 0 || p.opens.length > 0))
  if (usable.length === 0) return null
  const rotations: number[] = [0]
  if (opts.rotationStep > 0) {
    for (let a = opts.rotationStep; a < 360 - 1e-9; a += opts.rotationStep) rotations.push(a)
  }
  const mirrors = opts.mirror ? [false, true] : [false]

  // Minimal bbox width each part can present, over all allowed orientations.
  let maxPartMinW = 0
  let minPartDim = Infinity
  let totalArea = 0
  const partRotations = new Map(usable.map((p) => [p.id, partOrientations(p, rotations, opts)]))
  for (const p of usable) {
    let best = Infinity
    for (const rot of partRotations.get(p.id)!) {
      const { w } = orientedBBox(p, (rot * Math.PI) / 180)
      if (w < best) best = w
    }
    maxPartMinW = Math.max(maxPartMinW, best)
    minPartDim = Math.min(minPartDim, Math.min(p.width, p.height))
    totalArea += p.area * p.count
  }

  const margin = Math.max(0, opts.margin)
  const sheetW =
    opts.sheetWidth ?? Math.max(Math.sqrt(totalArea * 1.8), maxPartMinW * 1.02 + 2 * opts.gap) + 2 * margin
  const sheetH = opts.sheetWidth != null ? opts.sheetHeight : null
  const innerWU = Math.max(sheetW - 2 * margin, 1e-6)
  const innerHU = sheetH != null ? Math.max(sheetH - 2 * margin, 1e-6) : null

  let res = opts.resolution ?? autoResolution(innerWU, minPartDim)
  // Cap the grid at MAX_GRID cells along the sheet: a much finer resolution than
  // that only buys memory use and run time (and can hang the page outright).
  res = Math.max(res, 1e-4, innerWU / MAX_GRID, (innerHU ?? 0) / MAX_GRID)
  const scale = 1 / res

  // Fits are decided on exact pixel extents (see findFit), so a part as wide as
  // the sheet still fits when the sheet is not a whole number of pixels.
  const innerWPx = innerWU * scale
  const innerHPx = innerHU != null ? innerHU * scale : null
  const innerW = Math.max(1, Math.ceil(innerWPx - PX_EPS))
  // Round up so the pixel gap never undercuts the requested clearance.
  const gapPx = Math.max(0, Math.ceil(opts.gap * scale - 1e-9))
  const pad = gapPx
  // The contact grid uses one extra pad pixel so a mask's cells can coincide with
  // zones dilated one px past the gap: overlap there = "touching across the gap".
  const padC = pad + 1

  // Build instance list, biggest first.
  const instances: NestPart[] = []
  for (const p of usable) for (let i = 0; i < p.count; i++) instances.push(p)
  instances.sort((a, b) => b.area - a.area || Math.max(b.width, b.height) - Math.max(a.width, a.height))

  // Placement order strategies. Beyond plain biggest-first, mostly-empty parts
  // (C-channels, frames, brackets — more void than material inside their bbox) are
  // promoted so later parts can nest into their pockets and concavities: the pocket
  // has to exist before it can be filled, but area order alone places such
  // containers last since their material area is small. Leading with only 1-2
  // containers keeps their pockets available for the big parts that follow instead
  // of letting the containers interlock with each other first; each candidate
  // ordering runs a full greedy pass and the best result wins.
  const base = instances.map((_, i) => i)
  const orders: number[][] = [base]
  const isContainer = (p: NestPart) => voidArea(p) >= p.area
  const couldNest = usable
    .filter(isContainer)
    .some((c) => c.count > 1 || usable.some((p) => p !== c && p.area <= voidArea(c)))
  // `base` is area-sorted, so these keep biggest-first within each class.
  const nesting = instances.length > 1 && couldNest
  const containers = nesting ? base.filter((i) => isContainer(instances[i])) : []
  const fillers = nesting ? base.filter((i) => !isContainer(instances[i])) : []
  for (const k of [containers.length, 1, 2]) addOrder(instances, orders, leadOrder(containers, fillers, k))

  return {
    opts,
    experiments,
    rotations,
    mirrors,
    margin,
    sheetW,
    sheetH,
    innerWU,
    innerHU,
    res,
    scale,
    innerW,
    innerWPx,
    innerHPx,
    gapPx,
    pad,
    padC,
    totalArea,
    instances,
    orders,
    containers,
    fillers,
    maskCache: new Map(),
    partMasks: new Map(),
    masks: [],
    partRotations,
  }
}

/** The order that places `lead` containers first, then everything else, then
 * the remaining containers; null if there are not that many containers. */
function leadOrder(containers: number[], fillers: number[], lead: number): number[] | null {
  if (lead < 1 || lead > containers.length) return null
  return [...containers.slice(0, lead), ...fillers, ...containers.slice(lead)]
}

/** Add an order unless it places the same parts in the same sequence as one already there. */
function addOrder(instances: NestPart[], orders: number[][], order: number[] | null): void {
  if (!order) return
  const sameAs = (o: number[]) => order.every((idx, i) => instances[idx].id === instances[o[i]].id)
  if (!orders.some(sameAs)) orders.push(order)
}

/** A squared-up orientation is added when it shrinks a part's bounding box to
 * this share of what the rotation steps manage, or less (see partOrientations). */
const SQUARE_UP_GAIN = 0.9

/** The orientations a part may take, in degrees (see partOrientations). */
function rotationsFor(ctx: NestContext, p: NestPart): number[] {
  return ctx.partRotations.get(p.id) ?? ctx.rotations
}

/**
 * A part's allowed orientations: the rotation steps, plus — for a part drawn
 * askew — the angle at which its bounding box is smallest and the three
 * quarter turns from there. Quarter turns of a part that sits at 37 degrees in
 * its drawing are as arbitrary as that 37 degrees; squared up, it packs like
 * the rectangle it nearly is. Only when quarter turns (or finer) are allowed
 * anyway: with no rotation or half turns only, the drawn direction is taken
 * to matter (grain, a printed face). NestOptions.exactRotations turns it off.
 */
function partOrientations(p: NestPart, rotations: number[], opts: NestOptions): number[] {
  if (opts.exactRotations || opts.rotationStep <= 0 || opts.rotationStep > 90) return rotations
  const { angle, area } = minBoxAngle(p)
  // Only worth the extra orientations (each one is another scan of the sheet
  // per placement) if it makes the box clearly smaller than the allowed steps
  // already do. A rectangle drawn askew gains a lot; a curvy part whose
  // smallest box happens to sit a few degrees off gains nothing.
  let stepArea = Infinity
  for (const r of rotations) {
    const box = orientedBBox(p, (r * Math.PI) / 180)
    stepArea = Math.min(stepArea, box.w * box.h)
  }
  if (area > stepArea * SQUARE_UP_GAIN) return rotations
  return [...rotations, ...[0, 90, 180, 270].map((q) => (((angle + q) % 360) + 360) % 360)]
}

/**
 * The rotation (degrees) that makes a part's bounding box smallest. The
 * smallest box around a shape always lies along an edge of its convex hull,
 * so it is enough to try turning each hull edge level.
 */
function minBoxAngle(p: NestPart): { angle: number; area: number } {
  const pts = [...p.rings, ...p.opens].flat()
  if (pts.length < 3) return { angle: 0, area: p.width * p.height }
  // Convex hull (Andrew's monotone chain).
  const sorted = [...pts].sort((a, b) => a.x - b.x || a.y - b.y)
  const cross = (o: Pt, a: Pt, b: Pt): number => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x)
  const half = (list: Pt[]): Pt[] => {
    const out: Pt[] = []
    for (const q of list) {
      while (out.length >= 2 && cross(out[out.length - 2], out[out.length - 1], q) <= 0) out.pop()
      out.push(q)
    }
    out.pop()
    return out
  }
  const hull = [...half(sorted), ...half(sorted.reverse())]
  let bestArea = Infinity
  let best = 0
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i]
    const b = hull[(i + 1) % hull.length]
    const turn = -Math.atan2(b.y - a.y, b.x - a.x)
    const c = cos(turn)
    const s = sin(turn)
    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    for (const q of hull) {
      const x = q.x * c - q.y * s
      const y = q.x * s + q.y * c
      if (x < minX) minX = x
      if (x > maxX) maxX = x
      if (y < minY) minY = y
      if (y > maxY) maxY = y
    }
    const area = (maxX - minX) * (maxY - minY)
    if (area < bestArea - 1e-9) {
      bestArea = area
      best = (turn * 180) / Math.PI
    }
  }
  return { angle: best, area: bestArea }
}

function getMask(ctx: NestContext, p: NestPart, rot: number, mir: boolean): Mask | null {
  const key = `${p.id}|${rot}|${mir}`
  let m = ctx.maskCache.get(key)
  if (m !== undefined) return m
  m = buildMask(p, (rot * Math.PI) / 180, mir, ctx.scale)
  if (m && (m.wPx > ctx.innerWPx + PX_EPS || (ctx.innerHPx != null && m.hPx > ctx.innerHPx + PX_EPS))) m = null
  if (m) {
    // A symmetric part looks the same in several orientations (a rectangle at
    // 0 and 180 degrees, a disc at any angle). An orientation whose mask and
    // size repeat an earlier one would find the same fit with the same score
    // and lose the tie to it, so it is dropped here and never scanned.
    let built = ctx.partMasks.get(p.id)
    if (!built) ctx.partMasks.set(p.id, (built = []))
    if (built.some((o) => sameMask(o, m!))) m = null
    else {
      m.index = ctx.masks.length
      ctx.masks.push(m)
      built.push(m)
    }
  }
  ctx.maskCache.set(key, m)
  return m
}

/** Stage-1 passes: contact-scored passes over every candidate order, plus one
 * classic bottom-left pass on the plain order as a safety net for shapes where
 * snug placement loses; then the plain order again, both ways, with exact
 * settling (PassSpec.settle). */
export function planStage1(ctx: NestContext): PassSpec[] {
  const base = ctx.orders[0]
  return [
    ...ctx.orders.map((order) => ({ order, policy: 'contact' as Policy })),
    { order: base, policy: 'bl' as Policy },
    // Settling pays off where parts tile; the container-first orders exist for
    // parts that interlock, which is where it gets in the way.
    { order: base, policy: 'contact' as Policy, settle: true },
    { order: base, policy: 'bl' as Policy, settle: true },
    // Filling windows and gaps first keeps offcuts whole (PassSpec.fill).
    { order: base, policy: 'contact' as Policy, fill: true },
    { order: base, policy: 'bl' as Policy, fill: true },
    { order: base, policy: 'contact' as Policy, fill: true, stack: true },
    { order: base, policy: 'bl' as Policy, fill: true, stack: true },
  ]
}

/**
 * Stage-2 passes, planned from the stage-1 winner. Greedy top-up fills early
 * sheets with whatever fits, which can strand an awkward remainder (e.g. all
 * the bulky solids on sheet 1, all the sparse frames on sheet 2). When several
 * fixed-size sheets are needed anyway, additionally try balanced distributions:
 * pre-open a pool of sheets and spread the instances across them by area (each
 * to the least-loaded sheet, in placement order), so complementary shapes can
 * pair up on every sheet. Greedy can also overshoot the necessary sheet count
 * outright — e.g. parts that only pack when grouped right, like half-frames
 * enclosing their panels — so try pools smaller than the greedy result too,
 * down to the area lower bound; a pass that fits everything on fewer sheets
 * wins in betterPass().
 */
/**
 * planBalanced() only looks a couple of sheets below the best result so far,
 * and greedy overshoots by more the more copies there are. So the balanced
 * stage is repeated from each improved result, for as long as it saves a
 * sheet, at most this many times.
 */
export const MAX_BALANCE_ROUNDS = 8

/** Grid for PassResult.spanArea: this many rows and columns per sheet. */
const SPAN_STEPS = 256

export function planBalanced(ctx: NestContext, best: PassResult): PassSpec[] {
  const wantSheets = best.sheets.length
  if (ctx.sheetH == null || wantSheets <= 1 || ctx.instances.length <= wantSheets || best.failures.length > 0) {
    return []
  }
  const areaBound = Math.ceil(ctx.totalArea / (ctx.innerWU * ctx.innerHU!) - 1e-9)
  const lowK = Math.max(2, wantSheets - 2, Math.min(areaBound, wantSheets))
  const specs: PassSpec[] = []
  for (let pool = lowK; pool <= wantSheets; pool++) {
    // The container-first orders lead with one or two containers because that
    // is what one sheet needs: a frame or two to nest into, the parts that go
    // inside, then the frames that close over them. Dealt across a pool, one
    // or two leaders reach only the first sheets and the rest start with
    // loose parts that nothing can enclose any more. So give every sheet of
    // the pool its own leaders.
    const orders = [...ctx.orders]
    for (const k of [1, 2]) addOrder(ctx.instances, orders, leadOrder(ctx.containers, ctx.fillers, k * pool))
    for (const order of orders) {
      specs.push({ order, policy: 'contact', assign: dealAcross(ctx, order, pool), settle: best.settle, fill: best.fill, stack: best.stack })
    }
  }
  return specs
}

/**
 * Passes for the "keep improving" phase: after the planned passes have given a
 * result, more of the same with the placement order changed. A greedy pass
 * never revisits a choice, so the order parts go down in decides a lot, and
 * biggest-first is only usually right.
 *
 * Two kinds of spec. Without `from`, each one sorts by area times a random
 * factor (similar-sized parts trade places, big ones mostly stay early; how
 * much varies from spec to spec) and cycles through the placement policies,
 * with and without exact settling. With `from`, the spec of the best pass so
 * far, each one is that spec with a small change to its order: two parts
 * swapped, or one taken out and put back elsewhere, up to three times over.
 * That is the hill climbing of Burke et al. (2006): keep what is good about
 * the best order and try its neighbours. improveFrom() says when to use which.
 * When the best result so far needs several fixed-size sheets, most random
 * specs also deal the parts across that many sheets.
 *
 * Deterministic: spec number `start + i` is always the same for a given
 * context, sheet count and `from`, so a run is reproducible up to how many
 * specs the time budget lets through.
 */
export function planImprove(ctx: NestContext, best: PassResult, start: number, count: number, from: PassSpec | null = null): PassSpec[] {
  const base = ctx.orders[0]
  const pool = ctx.sheetH != null && best.failures.length === 0 ? best.sheets.length : 1
  const specs: PassSpec[] = []
  for (let k = start; k < start + count; k++) {
    const rnd = seededRandom(k)
    if (from && from.order.length > 1) {
      const n = from.order.length
      const order = [...from.order]
      const spec: PassSpec = { ...from, order }
      const insert = rnd() < 0.5
      const moves = 1 + Math.floor(rnd() * rnd() * 3)
      for (let m = 0; m < moves; m++) {
        // Trading places with a copy of the same part changes nothing: look
        // for two different ones (a few tries; all parts may be alike).
        for (let tries = 0; tries < 16; tries++) {
          const i = Math.min(n - 1, Math.floor(rnd() * n))
          const j = Math.min(n - 1, Math.floor(rnd() * n))
          if (i === j || ctx.instances[order[i]].id === ctx.instances[order[j]].id) continue
          if (insert) order.splice(j, 0, order.splice(i, 1)[0])
          else [order[i], order[j]] = [order[j], order[i]]
          break
        }
      }
      if (from.assign) {
        let dealt = 0
        for (const si of from.assign) dealt = Math.max(dealt, si + 1)
        spec.assign = dealAcross(ctx, order, Math.min(dealt, pool))
      }
      specs.push(spec)
      continue
    }
    const spread = 0.3 + (1.4 * (k % 16)) / 15
    const key = base.map((i) => ctx.instances[i].area * Math.exp((rnd() - 0.5) * spread))
    const order = base
      .map((_, n) => n)
      .sort((a, b) => key[b] - key[a] || a - b)
      .map((n) => base[n])
    const spec: PassSpec = { order, policy: k % 2 ? 'contact' : 'bl', settle: (k >> 1) % 2 === 1, fill: (k >> 2) % 2 === 1, stack: (k >> 2) % 4 === 3 }
    if (pool > 1 && k % 3 !== 0) spec.assign = dealAcross(ctx, order, pool)
    specs.push(spec)
  }
  return specs
}

/**
 * Whether improvement spec number `start` should climb from the best pass so
 * far (planImprove's `from`) or be a random order. The first quarter of a
 * search is random orders, to find a good region; the rest climbs. With no
 * set number of layouts (a time budget), climbing starts after 32.
 */
export function improveFrom(start: number, attempts: number): boolean {
  return start >= (Number.isFinite(attempts) ? attempts / 4 : 32)
}

/** A small seeded generator (mulberry32): every spec number has its own stream. */
function seededRandom(k: number): () => number {
  let seed = (Math.imul(k + 1, 0x9e3779b1) ^ 0x5bd1e995) >>> 0
  return (): number => {
    seed = (seed + 0x6d2b79f5) >>> 0
    let t = seed
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Deal an order across `pool` sheets: each part to the least-loaded sheet so far. */
function dealAcross(ctx: NestContext, order: number[], pool: number): number[] {
  const load = new Array<number>(pool).fill(0)
  return order.map((idx) => {
    let si = 0
    for (let i = 1; i < pool; i++) if (load[i] < load[si]) si = i
    load[si] += ctx.instances[idx].area
    return si
  })
}

/**
 * Pass comparison, in the order of the README's optimization goal: more parts
 * placed > fewer sheets > less stock consumed > (gap 0) more shared cut line
 * and more reusable leftover, in the order NestOptions.prefer asks for > a
 * nest that keeps to itself > tighter per-sheet boxes. Ties keep `b`, so
 * folding in spec order keeps the earlier pass regardless of which thread
 * finished first.
 */
export function betterPass(a: PassResult, b: PassResult): boolean {
  if (a.placements.length !== b.placements.length) return a.placements.length > b.placements.length
  if (a.sheets.length !== b.sheets.length) return a.sheets.length < b.sheets.length
  if (Math.abs(a.stockArea - b.stockArea) > 1e-9) return a.stockArea < b.stockArea
  // The same sheets consumed: what differs is what is left of them to reuse.
  // Both measured with some slack (a coarse grid; float sums): a difference
  // has to be worth having before it decides.
  const shared = (): number => (Math.abs(a.sharedCut - b.sharedCut) > 0.01 * Math.max(a.sharedCut, b.sharedCut, 1) ? a.sharedCut - b.sharedCut : 0)
  const leftover = (): number => (Math.abs(a.leftoverScore - b.leftoverScore) > 0.002 ? a.leftoverScore - b.leftoverScore : 0)
  const d = a.sharedFirst ? shared() || leftover() : leftover() || shared()
  if (d !== 0) return d > 0
  if (Math.abs(a.spanArea - b.spanArea) > 1e-6) return a.spanArea < b.spanArea
  return a.usedArea < b.usedArea - 1e-9
}

/** Each sheet's stock rectangle, for the leftover measure: the sheet, the used
 * length of a strip, or (no sheet at all) the nest's bounding box. */
function stockRect(ctx: NestContext, s: SheetInfo): { w: number; h: number } {
  if (ctx.sheetH != null) return { w: ctx.sheetW, h: ctx.sheetH }
  return { w: ctx.opts.sheetWidth != null ? ctx.sheetW : s.usedW, h: s.usedH }
}

const shapesOf = new WeakMap<NestContext, Map<number, NestPart>>()

/** The parts by id, as the leftover measures take them. */
function shapesFor(ctx: NestContext): Map<number, NestPart> {
  let shapes = shapesOf.get(ctx)
  if (!shapes) shapesOf.set(ctx, (shapes = new Map(ctx.instances.map((p) => [p.id, p]))))
  return shapes
}

/** The leftover rules the options ask for. */
function leftoverRules(ctx: NestContext): LeftoverRules {
  return {
    minShare: ctx.opts.minOffcut ?? DEFAULT_LEFTOVER_RULES.minShare,
    minWidth: ctx.opts.minOffcutWidth ?? DEFAULT_LEFTOVER_RULES.minWidth,
    exponent: ctx.opts.offcuts === 'total' ? 1 : ctx.opts.offcuts === 'balanced' ? 1.25 : DEFAULT_LEFTOVER_RULES.exponent,
  }
}

/** Leftover and shared cut line of a layout (see leftover.ts). */
function measureLayout(ctx: NestContext, placements: Placement[], sheets: SheetInfo[], engine: RasterEngine): { leftover: Leftover; sharedCut: number | null } {
  const shapes = shapesFor(ctx)
  const leftover = nestLeftover(shapes, placements, sheets.length, (si) => stockRect(ctx, sheets[si]), leftoverRules(ctx), engine.sheetLeftover)
  if (ctx.opts.gap > 0 || sheets.length === 0) return { leftover, sharedCut: null }
  const side = Math.min(ctx.sheetW, ctx.sheetH ?? ctx.sheetW)
  return { leftover, sharedCut: sharedCutLength(shapes, placements, 1e-5 * side, 0.01 * side) }
}

/** Where the grid search put a part: a sheet, an orientation and a pixel position. */
export interface RasterFit {
  sheet: number
  /** Orientation handle to pass back to RasterEngine.stamp(). */
  mask: number
  x: number
  y: number
  partId: number
  theta: number
  mirror: boolean
  /** Bounding-box min and size of the oriented part, in drawing units. */
  offX: number
  offY: number
  wU: number
  hU: number
}

/**
 * The grid half of a placement pass: finding where a part fits among what has
 * been stamped so far, and stamping. Implemented in TypeScript below and in
 * Rust/WASM (nest-core); both must give identical answers. The pass itself —
 * the order, the exact positioning, the bookkeeping — is runPassSpec().
 */
export interface RasterEngine {
  /** Start a pass with `pool` empty sheets already open. */
  /** `fill`: 0 = off, 1 = PassSpec.fill, 2 = fill with PassSpec.stack. */
  beginPass(policy: Policy, pool: number, fill: number): void
  /**
   * Best free position for instance `instance` (an index into
   * NestContext.instances): on sheet `target` if it fits there (-1: no
   * preference), else on the first sheet with room, else on a new sheet.
   * Null if the part fits no sheet at all. Does not stamp. With `overhang`
   * the position may stick out up to OVERHANG pixels past the sheet's far
   * edges; the caller has to check the final position itself.
   */
  place(instance: number, target: number, overhang: boolean): RasterFit | null
  /**
   * Mark a placed part as occupied. (x, y) is the pixel its bounding-box min
   * falls into; `spanX` / `spanY` say it sits between pixels on that axis and
   * so also reaches into the pixels one further.
   */
  stamp(sheet: number, mask: number, x: number, y: number, spanX: boolean, spanY: boolean): void
  sheetCount(): number
  /**
   * The orientation a placed part was placed with, as a handle for stamp()
   * and with its bounding box (drawing units); null if the instance has no
   * orientation at that turn. For putting a finished layout back on the grid.
   */
  maskOf(instance: number, theta: number, mirror: boolean): { mask: number; offX: number; offY: number; wU: number; hU: number } | null
  /** Mark the pixels [x0, x1) x [y0, y1) of a sheet as taken, with no spacing around them. */
  block(sheet: number, x0: number, y0: number, x1: number, y1: number): void
  /** The leftover pieces of one sheet (SheetMeasure in leftover.ts). */
  sheetLeftover: SheetMeasure
}

/** The TypeScript RasterEngine. */
export function tsRaster(ctx: NestContext): RasterEngine {
  const { innerW, gapPx, pad: PAD, padC: PADC, mirrors } = ctx
  let policy: Policy = 'bl'
  let fill = 0
  let sheets: Sheet[] = []

  const newSheet = (): Sheet => {
    const occC = new BitGrid(innerW + 2 * PADC + OVERHANG + 1, Math.max(128, PADC + 1))
    // Sheet floor counts as contact.
    for (let y = 0; y <= PADC; y++) occC.fillSpan(y, 0, occC.w - 1)
    return { occ: new BitGrid(innerW + 2 * PAD + OVERHANG + 1, 128), occC, contactRows: 0, topNest: 0, fits: new Map(), fitsOver: new Map(), fitsCap: [new Map(), new Map()], usedW: 0, usedH: 0, rowLo: [], rowHi: [], colLo: [], colHi: [], hull: null, freeRun: [] }
  }

  // Keep occC's left/right sheet-edge columns marked as rows grow.
  const ensureContact = (sheet: Sheet, rows: number): void => {
    const g = sheet.occC
    g.ensureRows(rows)
    if (sheet.contactRows < g.h) {
      for (let y = sheet.contactRows; y < g.h; y++) {
        g.fillSpan(y, 0, PADC)
        g.fillSpan(y, PADC + innerW - 1, g.w - 1)
      }
      sheet.contactRows = g.h
    }
  }

  /** Touching-perimeter score: mask cells within one px of placed material or a sheet edge. */
  const contactAt = (sheet: Sheet, mask: Mask, x: number, y: number): number => {
    ensureContact(sheet, y + PADC + mask.h)
    return overlapCount(sheet.occC, mask.grid, x + PADC, y + PADC)
  }

  const posBetter = (y: number, x: number, cur: { y: number; x: number }): boolean =>
    y < cur.y || (y === cur.y && x < cur.x)

  // Best position for any allowed orientation of p on one sheet: the policy picks
  // among each orientation's lowest-left fit.
  // Best position for any allowed orientation of p on one sheet: the policy picks
  // among each orientation's lowest-left fit.
  const bestOnSheet = (p: NestPart, sheet: Sheet, overhang: boolean): { mask: Mask; x: number; y: number } | null => {
    // PassSpec.fill: how much a position would add to what the sheet already
    // uses — length for a strip, bounding-box area otherwise.
    const fillFirst = fill > 0
    const strip = ctx.sheetH == null && ctx.opts.sheetWidth != null
    const growth = (mask: Mask, x: number, y: number): number => {
      const w = Math.max(sheet.usedW, x + mask.w)
      const h = Math.max(sheet.usedH, y + mask.h)
      return strip ? h - sheet.usedH : w * h - sheet.usedW * sheet.usedH
    }
    // Among positions that grow the box equally (usually: not at all), how
    // much wider the nest gets row by row and taller column by column. A spot
    // in a frame's window adds nothing; the slack beside a staggered frame
    // does, and is better left joined to the offcut.
    const spanGrowth = (mask: Mask, x: number, y: number): number => {
      let sum = 0
      for (let r = y; r < y + mask.h; r++) {
        const hi = sheet.rowHi[r] ?? 0
        sum += hi === 0 ? mask.w : Math.max(hi, x + mask.w) - Math.min(sheet.rowLo[r], x) - (hi - sheet.rowLo[r])
      }
      for (let c = x; c < x + mask.w; c++) {
        const hi = sheet.colHi[c] ?? 0
        sum += hi === 0 ? mask.h : Math.max(hi, y + mask.h) - Math.min(sheet.colLo[c], y) - (hi - sheet.colLo[c])
      }
      return sum
    }
    let sheetBest: { mask: Mask; x: number; y: number } | null = null
    let bestContact = -1
    let bestGrowth = Infinity
    let bestSpan = Infinity
    const offer = (mask: Mask, x: number, y: number): void => {
      const g = fillFirst ? growth(mask, x, y) : 0
      if (sheetBest && g > bestGrowth) return
      const sp = fillFirst ? spanGrowth(mask, x, y) : 0
      const c = policy === 'contact' ? contactAt(sheet, mask, x, y) : 0
      const better =
        !sheetBest ||
        g < bestGrowth ||
        sp < bestSpan ||
        (sp === bestSpan && (c > bestContact || (c === bestContact && posBetter(y, x, sheetBest))))
      if (better) {
        sheetBest = { mask, x, y }
        bestContact = c
        bestGrowth = g
        bestSpan = sp
      }
    }
    for (const mir of mirrors) {
      for (const rot of rotationsFor(ctx, p)) {
        const mask = getMask(ctx, p, rot, mir)
        if (!mask) continue
        const pos = findFit(sheet, mask, ctx, overhang)
        if (!pos) continue
        offer(mask, pos.x, pos.y)
        // The lowest spot may lie outside what is used so far while a hole or
        // gap inside it is free: look for one of those too.
        if (fillFirst && !strip && growth(mask, pos.x, pos.y) > 0 && sheet.usedW >= mask.w && sheet.usedH >= mask.h) {
          const inside = findFit(sheet, mask, ctx, false, { x: sheet.usedW - mask.w, y: sheet.usedH - mask.h })
          if (inside) offer(mask, inside.x, inside.y)
        }
        // The lowest spot may also be slack beside the nest (next to a frame
        // that sits further in than its neighbour) while a window is free.
        if (fillFirst && !strip && sheet.hull && sheet.usedW >= mask.w && sheet.usedH >= mask.h && spanGrowth(mask, pos.x, pos.y) > 0) {
          const within = findFit(sheet, mask, ctx, false, { x: sheet.usedW - mask.w, y: sheet.usedH - mask.h }, true)
          if (within) offer(mask, within.x, within.y)
        }
        // Or one that makes the nest taller but no wider (stacked on what is
        // there, where the lowest spot is beside it): the smaller box wins.
        if (fill === 2 && !strip && growth(mask, pos.x, pos.y) > 0 && sheet.usedW >= mask.w) {
          const stacked = findFit(sheet, mask, ctx, false, { x: sheet.usedW - mask.w, y: Infinity })
          if (stacked) offer(mask, stacked.x, stacked.y)
        }
      }
    }
    return sheetBest
  }

  return {
    beginPass(pol, pool, fillPass) {
      policy = pol
      fill = fillPass
      sheets = []
      while (sheets.length < pool) sheets.push(newSheet())
    },

    // With a target, the pass distributes work across a fixed pool of sheets
    // (fallback: any sheet that fits). Without one, earlier sheets win outright
    // so partially filled stock gets topped up first.
    place(instance, target, overhang) {
      const p = ctx.instances[instance]
      let best: { sheet: number; mask: Mask; x: number; y: number } | null = null
      if (target >= 0 && target < sheets.length) {
        const found = bestOnSheet(p, sheets[target], overhang)
        if (found) best = { sheet: target, ...found }
      }
      for (let si = 0; si < sheets.length && !best; si++) {
        if (si === target) continue
        const found = bestOnSheet(p, sheets[si], overhang)
        if (found) best = { sheet: si, ...found }
      }
      if (!best) {
        let fitsEmpty = false
        for (const mir of mirrors) for (const rot of rotationsFor(ctx, p)) if (getMask(ctx, p, rot, mir)) fitsEmpty = true
        if (!fitsEmpty) return null
        sheets.push(newSheet())
        const found = bestOnSheet(p, sheets[sheets.length - 1], overhang)
        if (!found) return null
        best = { sheet: sheets.length - 1, ...found }
      }
      const m = best.mask
      return {
        sheet: best.sheet,
        mask: m.index,
        x: best.x,
        y: best.y,
        partId: p.id,
        theta: m.theta,
        mirror: m.mirror,
        offX: m.offX,
        offY: m.offY,
        wU: m.wU,
        hU: m.hU,
      }
    },

    stamp(si, maskIndex, x, y, spanX, spanY) {
      const sheet = sheets[si]
      const mask = ctx.masks[maskIndex]
      if (!mask.dilated) mask.dilated = dilate(mask.grid, gapPx)
      if (policy === 'contact' && !mask.dilatedC) mask.dilatedC = dilate(mask.grid, gapPx + 1)
      // A part between pixels is covered by its whole-pixel mask at both
      // neighbouring positions.
      for (let dy = 0; dy <= (spanY ? 1 : 0); dy++) {
        for (let dx = 0; dx <= (spanX ? 1 : 0); dx++) {
          // Occupancy coords are nest coords + PAD; the dilated stamp cancels the pad.
          orInto(sheet.occ, mask.dilated, x + dx, y + dy)
          if (policy === 'contact') {
            ensureContact(sheet, y + dy + mask.dilatedC!.h)
            orInto(sheet.occC, mask.dilatedC!, x + dx, y + dy)
          }
        }
      }
      const occW = Math.min(sheet.occ.w, PAD + innerW + OVERHANG + 1)
      for (let r = y, end = y + (spanY ? 1 : 0) + mask.dilated.h; r < end; r++) sheet.freeRun[r] = longestRun(sheet.occ, r, PAD, occW, 0)
      sheet.topNest = Math.max(sheet.topNest, y + (spanY ? 1 : 0) + mask.h + gapPx)
      sheet.usedW = Math.max(sheet.usedW, x + (spanX ? 1 : 0) + mask.w)
      sheet.usedH = Math.max(sheet.usedH, y + (spanY ? 1 : 0) + mask.h)
      const x1 = x + (spanX ? 1 : 0) + mask.w
      const y1 = y + (spanY ? 1 : 0) + mask.h
      for (let r = y; r < y1; r++) {
        const hi = sheet.rowHi[r] ?? 0
        sheet.rowLo[r] = hi === 0 ? x : Math.min(sheet.rowLo[r], x)
        sheet.rowHi[r] = Math.max(hi, x1)
      }
      for (let c = x; c < x1; c++) {
        const hi = sheet.colHi[c] ?? 0
        sheet.colLo[c] = hi === 0 ? y : Math.min(sheet.colLo[c], y)
        sheet.colHi[c] = Math.max(hi, y1)
      }
      if (fill > 0) {
        // Sheet.hull: redo every row this stamp touched, spacing halo included.
        const hull = (sheet.hull ??= new BitGrid(sheet.occ.w, 128))
        const occ = sheet.occ
        const last = Math.min(sheet.usedH, y1 + gapPx) - 1
        occ.ensureRows(last + PAD + 1)
        hull.ensureRows(last + PAD + 1)
        for (let r = Math.max(0, y - gapPx); r <= last; r++) {
          const row = (r + PAD) * occ.words
          hull.data.set(occ.data.subarray(row, row + occ.words), row)
          const hi = sheet.rowHi[r] ?? 0
          if (hi === 0) hull.fillSpan(r + PAD, 0, hull.w - 1)
          else {
            hull.fillSpan(r + PAD, 0, sheet.rowLo[r] + PAD - 1)
            hull.fillSpan(r + PAD, hi + PAD, hull.w - 1)
          }
        }
      }
    },

    sheetCount: () => sheets.length,

    maskOf(instance, theta, mirror) {
      const p = ctx.instances[instance]
      for (const mir of mirrors) {
        for (const rot of rotationsFor(ctx, p)) {
          const m = getMask(ctx, p, rot, mir)
          if (m && m.mirror === mirror && Math.abs(m.theta - theta) < 1e-12) return { mask: m.index, offX: m.offX, offY: m.offY, wU: m.wU, hU: m.hU }
        }
      }
      return null
    },

    block(si, x0, y0, x1, y1) {
      const sheet = sheets[si]
      x1 = Math.min(x1, innerW + OVERHANG)
      if (x1 <= x0 || y1 <= y0) return
      sheet.occ.ensureRows(y1 + PAD)
      const occW = Math.min(sheet.occ.w, PAD + innerW + OVERHANG + 1)
      for (let r = y0 + PAD; r < y1 + PAD; r++) {
        sheet.occ.fillSpan(r, x0 + PAD, x1 + PAD - 1)
        sheet.freeRun[r] = longestRun(sheet.occ, r, PAD, occW, 0)
      }
      sheet.topNest = Math.max(sheet.topNest, y1)
    },

    sheetLeftover: measureSheet(shapesFor(ctx)),
  }
}

/**
 * Run one greedy placement pass. Pure w.r.t. (ctx's parts+opts, spec).
 *
 * Each part is given a free position on the pixel grid and stamped there. With
 * spec.settle it is first slid on its exact geometry until it is the spacing
 * away from what is already placed, so the next part starts from where its
 * neighbour really ends; otherwise the whole pass is compacted the same way
 * once at the end. Either way the result holds exact positions.
 */
export function runPassSpec(
  ctx: NestContext,
  spec: PassSpec,
  onProgress?: ProgressFn,
  engine: RasterEngine = tsRaster(ctx)
): PassResult {
  const { margin, res, scale } = ctx
  const assign = spec.assign
  let pool = 0
  for (const si of assign ?? []) pool = Math.max(pool, si + 1)
  engine.beginPass(spec.policy, pool, spec.fill ? (spec.stack ? 2 : 1) : 0)

  // Exact geometry of everything placed so far.
  let size = 0
  for (const p of ctx.instances) size += (p.width + p.height) / 2
  const extent = Math.max(ctx.sheetW, ctx.sheetH ?? (4 * ctx.totalArea) / ctx.innerWU, 1)
  const layout = new ExactLayout(
    ctx.instances,
    margin,
    Math.max(0, ctx.opts.gap),
    extent * 1e-9,
    Math.max(size / ctx.instances.length, ctx.innerWU / 256, 1e-9)
  )

  const placements: Placement[] = []
  const fits: RasterFit[] = []
  const failures = new Set<number>()
  let placedArea = 0

  for (let oi = 0; oi < spec.order.length; oi++) {
    const p = ctx.instances[spec.order[oi]]
    const target = assign?.[oi] ?? -1
    const at = (fit: RasterFit): Placement => ({
      partId: fit.partId,
      sheet: fit.sheet,
      theta: fit.theta,
      mirror: fit.mirror,
      tx: margin + fit.x * res - fit.offX,
      ty: margin + fit.y * res - fit.offY,
    })
    let fit = engine.place(spec.order[oi], target, !!spec.settle)
    let pl = fit && at(fit)
    let item = fit && spec.settle ? layout.add(pl!) : null
    if (fit && item) {
      layout.settle(item)
      // The search may have reached past the sheet's far edges (OVERHANG). If
      // settling did not bring the part back inside, take the best position
      // that is inside to begin with.
      const farX = item.tx + fit.offX + fit.wU - margin
      const farY = item.ty + fit.offY + fit.hU - margin
      if (farX > ctx.innerWU + layout.eps || (ctx.innerHU != null && farY > ctx.innerHU + layout.eps)) {
        layout.remove(item)
        fit = engine.place(spec.order[oi], target, false)
        pl = fit && at(fit)
        item = fit ? layout.add(pl!) : null
        if (item) layout.settle(item)
      }
    }
    if (!fit || !pl) {
      failures.add(p.id)
      onProgress?.(oi + 1, spec.order.length)
      continue
    }
    let x = fit.x
    let y = fit.y
    let spanX = false
    let spanY = false
    if (item) {
      pl.tx = item.tx
      pl.ty = item.ty
      // Back to pixels. The part only ever moves down and left from a whole
      // pixel, so the pixels it now reaches into lie within the fit found.
      const px = Math.max(0, snapPx((pl.tx + fit.offX - margin) * scale))
      const py = Math.max(0, snapPx((pl.ty + fit.offY - margin) * scale))
      x = Math.min(fit.x, Math.floor(px))
      y = Math.min(fit.y, Math.floor(py))
      spanX = x < fit.x && px > x
      spanY = y < fit.y && py > y
    }
    engine.stamp(fit.sheet, fit.mask, x, y, spanX, spanY)
    placements.push(pl)
    fits.push(fit)
    placedArea += p.area
    onProgress?.(oi + 1, spec.order.length)
  }

  if (!spec.settle && placements.length > 0) {
    const compact = compactPlacements(ctx.instances, placements, margin, Math.max(0, ctx.opts.gap))
    compact.placements.forEach((c, i) => {
      placements[i].tx = c.tx
      placements[i].ty = c.ty
    })
  }
  const used: { w: number; h: number; placed: number }[] = []
  placements.forEach((pl, i) => {
    while (used.length <= pl.sheet) used.push({ w: 0, h: 0, placed: 0 })
    const u = used[pl.sheet]
    u.w = Math.max(u.w, pl.tx + fits[i].offX + fits[i].wU)
    u.h = Math.max(u.h, pl.ty + fits[i].offY + fits[i].hU)
    u.placed++
  })

  // Drop sheets that ended up empty (possible with `assign`) and renumber.
  const remap = new Map<number, number>()
  const sheetInfos: SheetInfo[] = []
  used.forEach((u, i) => {
    if (u.placed === 0) return
    remap.set(i, sheetInfos.length)
    sheetInfos.push({ usedW: u.w + margin, usedH: u.h + margin, placed: u.placed })
  })
  for (const pl of placements) pl.sheet = remap.get(pl.sheet)!

  // PassResult.spanArea, on a coarse grid over the sheet.
  let spanArea = 0
  if (ctx.sheetH != null) {
    const stepX = ctx.innerWU / SPAN_STEPS
    const stepY = ctx.innerHU! / SPAN_STEPS
    const lo = new Float64Array(2 * SPAN_STEPS)
    const hi = new Float64Array(2 * SPAN_STEPS)
    for (let si = 0; si < sheetInfos.length; si++) {
      lo.fill(Infinity)
      hi.fill(-Infinity)
      placements.forEach((pl, i) => {
        if (pl.sheet !== si) return
        const x0 = pl.tx + fits[i].offX - margin
        const y0 = pl.ty + fits[i].offY - margin
        const x1 = x0 + fits[i].wU
        const y1 = y0 + fits[i].hU
        const cell = (v: number, step: number): number => Math.min(SPAN_STEPS - 1, Math.max(0, Math.floor(v / step)))
        for (let r = cell(y0 + 1e-9, stepY); r <= cell(y1 - 1e-9, stepY); r++) {
          lo[r] = Math.min(lo[r], x0)
          hi[r] = Math.max(hi[r], x1)
        }
        for (let c = cell(x0 + 1e-9, stepX); c <= cell(x1 - 1e-9, stepX); c++) {
          lo[SPAN_STEPS + c] = Math.min(lo[SPAN_STEPS + c], y0)
          hi[SPAN_STEPS + c] = Math.max(hi[SPAN_STEPS + c], y1)
        }
      })
      for (let k = 0; k < 2 * SPAN_STEPS; k++) {
        if (hi[k] > lo[k]) spanArea += (hi[k] - lo[k]) / (k < SPAN_STEPS ? ctx.innerWU : ctx.innerHU!)
      }
    }
  }

  const stockArea = sheetStockArea(ctx, sheetInfos)
  let usedArea = 0
  for (const s of sheetInfos) usedArea += s.usedW * s.usedH
  const measured = measureLayout(ctx, placements, sheetInfos, engine)
  const leftoverScore = measured.leftover.score
  const sharedCut = (measured.sharedCut ?? 0) / Math.min(ctx.sheetW, ctx.sheetH ?? ctx.sheetW)
  const sharedFirst = measured.sharedCut != null && ctx.opts.prefer !== 'leftover'
  return { placements, sheets: sheetInfos, placedArea, stockArea, usedArea, leftoverScore, sharedCut, sharedFirst, spanArea, failures: [...failures], settle: !!spec.settle, fill: !!spec.fill, stack: !!(spec.fill && spec.stack) }
}

/**
 * Move small parts out of the offcuts. A pass puts each part where the grid
 * search and the dealing across sheets send it, without asking what that does
 * to the leftover: a washer ends up in the middle of a free area, a strip in
 * an empty window, while there is scrap space that nothing else will use.
 *
 * So, with the layout back on the grid and every leftover piece worth keeping
 * marked as taken: each part smaller than the smallest such piece is taken out
 * in turn. If that frees leftover, it is offered the lowest spot on each sheet
 * that is in no offcut, and moves to where the reusable leftover comes out
 * largest; if no spot gains, it stays. In a second round, small parts on later
 * sheets move to such a spot on an earlier sheet. After each round the parts
 * are slid together again and the layout is kept if it ranks better
 * (betterPass). Fixed-size sheets only. A sheet that ends up empty is dropped.
 * Returns the pass itself if nothing came of it.
 */
export function tidySmallParts(ctx: NestContext, pass: PassResult, engine: RasterEngine = tsRaster(ctx)): PassResult {
  if (ctx.sheetH == null || pass.failures.length > 0 || pass.placements.length < 2) return pass
  const { margin, res, scale } = ctx
  const rules = leftoverRules(ctx)
  const sheetCount = pass.sheets.length
  const [sheetW, sheetH] = [ctx.sheetW, ctx.sheetH]
  const small = rules.minShare * sheetW * sheetH
  const shapes = shapesFor(ctx)
  const instanceOf = new Map<number, number>()
  ctx.instances.forEach((p, i) => {
    if (!instanceOf.has(p.id)) instanceOf.set(p.id, i)
  })
  const placements = pass.placements.map((pl) => ({ ...pl }))
  const candidates = placements.map((_, i) => i).filter((i) => shapes.get(placements[i].partId)!.area < small)
  if (candidates.length === 0) return pass
  candidates.sort((a, b) => shapes.get(placements[b].partId)!.area - shapes.get(placements[a].partId)!.area || a - b)

  // The layout back on the grid.
  engine.beginPass('bl', sheetCount, 0)
  for (const pl of placements) {
    const m = engine.maskOf(instanceOf.get(pl.partId)!, pl.theta, pl.mirror)
    if (!m) return pass
    const px = Math.max(0, snapPx((pl.tx + m.offX - margin) * scale))
    const py = Math.max(0, snapPx((pl.ty + m.offY - margin) * scale))
    engine.stamp(pl.sheet, m.mask, Math.floor(px), Math.floor(py), px > Math.floor(px), py > Math.floor(py))
  }
  const on = (sheet: number, without = -1): PlacedAt[] => placements.filter((pl, i) => pl.sheet === sheet && i !== without)
  const piecesOf = (list: PlacedAt[]): LeftoverPiece[] => engine.sheetLeftover(list, sheetW, sheetH, rules)
  const scoreOf = (pieces: LeftoverPiece[]): number => pieces.reduce((sum, piece) => sum + pieceScore(piece, sheetW, sheetH, rules), 0)
  // Offcuts are off limits: mark them as taken (the margin is no part of the grid).
  const keepOut = (sheet: number, pieces: LeftoverPiece[]): void => {
    for (const piece of pieces) {
      const x0 = Math.max(0, Math.floor(snapPx((piece.x - margin) * scale)))
      const y0 = Math.max(0, Math.floor(snapPx((piece.y - margin) * scale)))
      engine.block(sheet, x0, y0, Math.ceil(snapPx((piece.x + piece.w - margin) * scale)), Math.ceil(snapPx((piece.y + piece.h - margin) * scale)))
    }
  }
  const score: number[] = []
  for (let s = 0; s < sheetCount; s++) {
    const pieces = piecesOf(on(s))
    score.push(scoreOf(pieces))
    keepOut(s, pieces)
  }

  let moved = 0
  for (const i of candidates) {
    const from = placements[i].sheet
    const without = on(from, i)
    const piecesWithout = piecesOf(without)
    const scoreWithout = scoreOf(piecesWithout)
    // Putting a part on a sheet never adds leftover there, so a move gains at
    // most what taking the part away frees: where that is nothing, it stays.
    if (scoreWithout - score[from] <= MIN_GAIN) continue
    let best: { fit: RasterFit; pl: Placement; gain: number; pieces: LeftoverPiece[] } | null = null
    for (let s = 0; s < sheetCount; s++) {
      const fit = engine.place(instanceOf.get(placements[i].partId)!, s, false)
      if (!fit || fit.sheet !== s) continue
      const pl: Placement = { partId: fit.partId, sheet: s, theta: fit.theta, mirror: fit.mirror, tx: margin + fit.x * res - fit.offX, ty: margin + fit.y * res - fit.offY }
      const pieces = piecesOf([...(s === from ? without : on(s)), pl])
      const gain = s === from ? scoreOf(pieces) - score[from] : scoreWithout + scoreOf(pieces) - score[from] - score[s]
      if (!best || gain > best.gain) best = { fit, pl, gain, pieces }
    }
    if (!best || best.gain <= MIN_GAIN) continue
    engine.stamp(best.pl.sheet, best.fit.mask, best.fit.x, best.fit.y, false, false)
    // What the move freed is an offcut now, and off limits like the others.
    if (best.pl.sheet !== from) {
      score[from] = scoreWithout
      keepOut(from, piecesWithout)
    }
    score[best.pl.sheet] = scoreOf(best.pieces)
    keepOut(best.pl.sheet, best.pieces)
    placements[i] = best.pl
    moved++
  }
  // The layout as a pass result: sheets a move emptied are dropped, and the
  // parts are slid together again, which is where a part taken out from
  // between two others pays off.
  const result = (): PassResult => {
    const remap = new Map<number, number>()
    for (let s = 0; s < sheetCount; s++) if (placements.some((pl) => pl.sheet === s)) remap.set(s, remap.size)
    const compact = compactPlacements(
      ctx.instances,
      placements.map((pl) => ({ ...pl, sheet: remap.get(pl.sheet)! })),
      margin,
      Math.max(0, ctx.opts.gap)
    )
    const sheets: SheetInfo[] = compact.extents.map((e, s) => ({
      usedW: e.maxX + margin,
      usedH: e.maxY + margin,
      placed: compact.placements.filter((pl) => pl.sheet === s).length,
    }))
    let usedArea = 0
    for (const s of sheets) usedArea += s.usedW * s.usedH
    const measured = measureLayout(ctx, compact.placements, sheets, engine)
    return {
      ...pass,
      placements: compact.placements,
      sheets,
      stockArea: sheetStockArea(ctx, sheets),
      usedArea,
      leftoverScore: measured.leftover.score,
      sharedCut: (measured.sharedCut ?? 0) / Math.min(sheetW, sheetH),
    }
  }
  let best = pass
  if (moved > 0) {
    const tidied = result()
    if (betterPass(tidied, best)) best = tidied
  }

  // Second round: a small part on a later sheet goes to an earlier one if
  // there is a spot for it outside the offcuts. That costs no leftover there,
  // and what it leaves behind can close up or join an offcut.
  let gathered = 0
  for (const i of candidates) {
    const from = placements[i].sheet
    for (let s = 0; s < from; s++) {
      const fit = engine.place(instanceOf.get(placements[i].partId)!, s, false)
      if (!fit || fit.sheet !== s) continue
      engine.stamp(s, fit.mask, fit.x, fit.y, false, false)
      placements[i] = { partId: fit.partId, sheet: s, theta: fit.theta, mirror: fit.mirror, tx: margin + fit.x * res - fit.offX, ty: margin + fit.y * res - fit.offY }
      gathered++
      break
    }
  }
  if (gathered > 0) {
    const tidied = result()
    if (betterPass(tidied, best)) best = tidied
  }
  return best
}

/** As in betterPass: a difference in leftover has to be worth having before it decides. */
const MIN_GAIN = 0.002

/**
 * Build the final NestResult from the winning pass, compacted on the exact
 * part geometry first (see compact.ts): the grid leaves neighbours up to a
 * pixel further apart than the spacing asks for.
 */
export function finalizeNest(ctx: NestContext, best: PassResult, engine: RasterEngine = tsRaster(ctx)): NestResult {
  // Small parts out of the offcuts first, if that makes a better layout.
  best = tidySmallParts(ctx, best, engine)
  let { placements, sheets, stockArea } = best
  if (placements.length > 0) {
    const compact = compactPlacements(ctx.instances, placements, ctx.margin, Math.max(0, ctx.opts.gap))
    placements = compact.placements
    sheets = sheets.map((s, i) => ({
      usedW: compact.extents[i].maxX + ctx.margin,
      usedH: compact.extents[i].maxY + ctx.margin,
      placed: s.placed,
    }))
    stockArea = sheetStockArea(ctx, sheets)
  }
  return {
    placements,
    sheets,
    sheetW: ctx.sheetW,
    sheetH: ctx.sheetH ?? null,
    resolution: ctx.res,
    utilization: stockArea > 0 ? best.placedArea / stockArea : 0,
    failures: best.failures,
    ...measureLayout(ctx, placements, sheets, engine),
  }
}

/** Stock consumed: whole sheets when the size is fixed, else the used extent. */
function sheetStockArea(ctx: NestContext, sheets: SheetInfo[]): number {
  let area = 0
  for (const s of sheets) {
    area += ctx.sheetH != null ? ctx.sheetW * ctx.sheetH : (ctx.opts.sheetWidth != null ? ctx.sheetW : s.usedW) * s.usedH
  }
  return area
}

/** Sequential driver: plan, run every pass in order, keep the best, finalize.
 * The app runs the same stages on a worker pool instead (see nest/worker.ts). */
export function nest(
  parts: NestPart[],
  opts: NestOptions,
  onProgress?: ProgressFn,
  experiments: Experiments = {},
  /** "Keep improving" after the planned passes (see planImprove): a number of
   * extra passes, or a time budget in milliseconds as the app uses. */
  improve: number | { ms: number } = 0,
  /** The grid engine to run the passes on, given the context it must match
   * (wasmRaster on a session built from the same parts and options); default:
   * the TypeScript engine. */
  makeEngine: (ctx: NestContext) => RasterEngine = tsRaster
): NestResult {
  const ctx = createNestContext(parts, opts, experiments)
  if (!ctx) {
    return { placements: [], sheets: [], sheetW: 0, sheetH: null, resolution: 1, utilization: 0, failures: [], leftover: { pieces: [], area: 0, worth: 0, score: 0 }, sharedCut: null }
  }
  const engine = makeEngine(ctx)
  const n = ctx.instances.length
  const stage1 = planStage1(ctx)
  let total = n * stage1.length
  let done = 0
  const run = (spec: PassSpec): PassResult => {
    const pass = runPassSpec(ctx, spec, (d) => onProgress?.(done + d, total), engine)
    done += n
    return pass
  }
  let best = run(stage1[0])
  let bestSpec = stage1[0]
  for (let i = 1; i < stage1.length; i++) {
    const pass = run(stage1[i])
    if (betterPass(pass, best)) {
      best = pass
      bestSpec = stage1[i]
    }
  }
  for (let round = 0; round < MAX_BALANCE_ROUNDS; round++) {
    const sheets = best.sheets.length
    const stage2 = planBalanced(ctx, best)
    total += n * stage2.length
    for (const spec of stage2) {
      const pass = run(spec)
      if (betterPass(pass, best)) {
        best = pass
        bestSpec = spec
      }
    }
    if (best.sheets.length >= sheets) break
  }
  const improvePasses = typeof improve === 'number' ? improve : Infinity
  const deadline = typeof improve === 'number' ? Infinity : performance.now() + improve.ms
  for (let done = 0; done < improvePasses && performance.now() < deadline; ) {
    // In batches, so that later specs deal across the best sheet count so far.
    const size = Math.min(typeof improve === 'number' ? 8 : 1, improvePasses - done)
    const batch = planImprove(ctx, best, done, size, improveFrom(done, improvePasses) ? bestSpec : null)
    total += n * batch.length
    for (const spec of batch) {
      const pass = run(spec)
      if (betterPass(pass, best)) {
        best = pass
        bestSpec = spec
      }
    }
    done += batch.length
  }
  return finalizeNest(ctx, best, engine)
}

/** How many extra rows of a mask findFit() checks for room (Mask.probes). */
const PROBES = 8

function sameMask(a: Mask, b: Mask): boolean {
  if (a.w !== b.w || a.h !== b.h || Math.abs(a.wPx - b.wPx) > PX_EPS || Math.abs(a.hPx - b.hPx) > PX_EPS) return false
  const da = a.grid.data
  const db = b.grid.data
  for (let i = 0; i < da.length; i++) if (da[i] !== db[i]) return false
  return true
}

function autoResolution(innerWU: number, minPartDim: number): number {
  const base = innerWU / 900
  const floor = innerWU / 4000
  const fine = Number.isFinite(minPartDim) && minPartDim > 0 ? minPartDim / 6 : base
  return Math.max(floor, Math.min(base, fine))
}

function orientedBBox(p: NestPart, theta: number): { w: number; h: number } {
  const c = cos(theta)
  const s = sin(theta)
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  const visit = (pt: Pt) => {
    const x = pt.x * c - pt.y * s
    const y = pt.x * s + pt.y * c
    if (x < minX) minX = x
    if (y < minY) minY = y
    if (x > maxX) maxX = x
    if (y > maxY) maxY = y
  }
  for (const r of p.rings) for (const pt of r) visit(pt)
  for (const o of p.opens) for (const pt of o) visit(pt)
  if (!Number.isFinite(minX)) return { w: 0, h: 0 }
  return { w: maxX - minX, h: maxY - minY }
}

function buildMask(p: NestPart, theta: number, mirror: boolean, scale: number): Mask | null {
  const c = cos(theta)
  const s = sin(theta)
  const xf = (pt: Pt): Pt => {
    const px = mirror ? -pt.x : pt.x
    return { x: px * c - pt.y * s, y: px * s + pt.y * c }
  }
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  const rings = p.rings.map((r) => r.map(xf))
  const opens = p.opens.map((o) => o.map(xf))
  for (const poly of [...rings, ...opens]) {
    for (const pt of poly) {
      if (pt.x < minX) minX = pt.x
      if (pt.y < minY) minY = pt.y
      if (pt.x > maxX) maxX = pt.x
      if (pt.y > maxY) maxY = pt.y
    }
  }
  if (!Number.isFinite(minX)) return null
  const shift = (poly: Pt[]) => {
    for (const pt of poly) {
      pt.x -= minX
      pt.y -= minY
    }
    return poly
  }
  rings.forEach(shift)
  opens.forEach(shift)
  const wU = maxX - minX
  const hU = maxY - minY
  const wPx = wU * scale
  const hPx = hU * scale
  const w = Math.max(1, Math.ceil(wPx - PX_EPS))
  const h = Math.max(1, Math.ceil(hPx - PX_EPS))
  if (w * h > 64_000_000) return null // pathological resolution/part combination
  const grid = rasterize(rings, opens, scale, w, h)
  const st = Math.max(1, Math.min(8, Math.floor(Math.min(w, h) / 6)))
  const band = bandMask(grid, st)
  let keyRow = 0
  let keyRun = 0
  for (let r = 0; r < h; r++) {
    const run = longestRun(grid, r, 0, w, 1)
    if (run > keyRun) {
      keyRun = run
      keyRow = r
    }
  }
  const keyCol = Math.max(0, nextRoom(grid, keyRow, 0, keyRun, 1))
  let bandRow = 0
  let bandRun = 0
  for (let r = 0; r < h; r++) {
    const run = longestRun(band, r, 0, w, 1)
    if (run > bandRun) {
      bandRun = run
      bandRow = r
    }
  }
  const bandCol = bandRun > 0 ? Math.max(0, nextRoom(band, bandRow, 0, bandRun, 1)) : 0
  const probes: number[] = []
  for (let k = 0; k < PROBES; k++) {
    const r = Math.floor(((2 * k + 1) * h) / (2 * PROBES))
    if (r !== keyRow && probes[probes.length - 2] !== r) probes.push(r, longestRun(grid, r, 0, w, 1))
  }
  return { index: -1, grid, w, h, wPx, hPx, offX: minX, offY: minY, wU, hU, theta, mirror, dilated: null, st, band, dilatedC: null, keyRow, keyCol, keyRun, probes, bandRow, bandCol, bandRun }
}

/**
 * Bottom-left first fit: the lowest row, then leftmost column, where the mask is
 * free. Rows go in bands of mask.st: sweeping the band mask proves every
 * position it rejects collides on all rows of the band, and a band with any
 * free position is refined row by row. Rows are scanned exhaustively in x —
 * collide()'s skip distances only jump over positions proven to collide — so
 * narrow slots, e.g. a snug pocket inside another part, are never skipped
 * over. Row topNest is always free at x = 0, so the scan ends there at the
 * latest. Resumes from the mask's previous fit on this sheet (see Sheet.fits).
 * Returns nest-space pixel coords, or null if the mask cannot fit (height limit).
 */
function findFit(
  sheet: Sheet,
  mask: Mask,
  ctx: NestContext,
  overhang: boolean,
  /** Only positions up to this column and row (to search inside what is already used). */
  cap?: { x: number; y: number },
  /** Search Sheet.hull instead of the plain occupancy (needs `cap`; not remembered). */
  hull = false
): { x: number; y: number } | null {
  const PAD = ctx.pad
  const over = overhang ? OVERHANG : 0
  const fits = overhang ? sheet.fitsOver : sheet.fits
  // Positions are whole pixels, but the part's far edge is checked exactly.
  let maxX = Math.floor(ctx.innerWPx - mask.wPx + PX_EPS) + over
  let yLimit = ctx.innerHPx != null ? Math.floor(ctx.innerHPx - mask.hPx + PX_EPS) + over : Infinity
  if (cap) {
    maxX = Math.min(maxX, cap.x)
    yLimit = Math.min(yLimit, cap.y)
  }
  if (maxX < 0) return null
  if (yLimit < 0) return null
  // A capped search can only resume from an earlier one under the same cap:
  // a wider cap may open up positions before the old result.
  // One remembered search per kind of cap: inside the used box, or its width only.
  const capCache = sheet.fitsCap[cap && cap.y === Infinity ? 1 : 0]
  const capped = cap ? capCache.get(mask) : undefined
  const prev = hull ? undefined : cap ? (capped && capped.capX === cap.x && capped.capY === cap.y ? capped.pos : undefined) : fits.get(mask)
  if (prev === null) return null
  const scanTop = Math.min(sheet.topNest, yLimit)
  const occ = hull ? sheet.hull! : sheet.occ
  // Leftmost free x >= x0 in row y, or -1.
  const scanRow = (y: number, x0: number): number => {
    const keyY = y + PAD + mask.keyRow
    for (let x = x0; x <= maxX; ) {
      // On to where the mask's longest stretch of cells next finds room.
      const c = nextRoom(occ, keyY, x + PAD + mask.keyCol, mask.keyRun)
      if (c < 0) return -1
      x = c - PAD - mask.keyCol
      if (x > maxX) return -1
      const d = collide(occ, mask.grid, x + PAD, y + PAD)
      if (d === 0) return x
      x += d
    }
    return -1
  }
  // Whether the mask's longest stretch of cells finds room in the row it would
  // land on (Sheet.freeRun): if not, no position in row y is free.
  const keyAt = PAD + mask.keyRow
  const freeRun = sheet.freeRun
  const probes = mask.probes
  const roomIn = (y: number): boolean => {
    const run = freeRun[y + keyAt]
    if (run !== undefined && run < mask.keyRun) return false
    for (let k = 0; k < probes.length; k += 2) {
      const r = freeRun[y + PAD + probes[k]]
      if (r !== undefined && r < probes[k + 1]) return false
    }
    return true
  }
  let found: { x: number; y: number } | null = null
  let y = 0
  if (prev) {
    if (roomIn(prev.y)) {
      occ.ensureRows(prev.y + PAD + mask.h)
      const x = scanRow(prev.y, prev.x)
      if (x >= 0) found = { x, y: prev.y }
    }
    y = prev.y + 1
  }
  while (!found && y <= scanTop) {
    const end = Math.min(y + mask.st - 1, scanTop)
    let room = false
    for (let fy = y; fy <= end && !room; fy++) room = roomIn(fy)
    if (!room) {
      y = end + 1
      continue
    }
    occ.ensureRows(end + PAD + mask.h)
    for (let x = 0; x <= maxX; ) {
      // A cell of the band mask stands for a cell of the mask on every row of
      // the band, so where the band mask's longest stretch has no room, no
      // row of the band has a free position either.
      if (mask.bandRun > 0) {
        const c = nextRoom(occ, y + PAD + mask.bandRow, x + PAD + mask.bandCol, mask.bandRun)
        if (c < 0) break
        x = c - PAD - mask.bandCol
        if (x > maxX) break
      }
      const d = collide(occ, mask.band, x + PAD, y + PAD)
      if (d === 0) {
        // Everything left of x collides on every band row.
        for (let fy = y; fy <= end && !found; fy++) {
          if (!roomIn(fy)) continue
          const fx = scanRow(fy, x)
          if (fx >= 0) found = { x: fx, y: fy }
        }
        break
      }
      x += d
    }
    y = end + 1
  }
  if (hull) return found
  if (cap) capCache.set(mask, { capX: cap.x, capY: cap.y, pos: found })
  else fits.set(mask, found)
  return found
}
