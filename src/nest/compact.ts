import { cos, sin } from './trig'
import { pointInPolygon, polygonArea } from '../geom'
import type { Pt } from '../geom'
import type { NestPart, Placement } from './nester'

/**
 * Exact-geometry compaction.
 *
 * The raster nester places parts on a pixel grid, so neighbours end up with up
 * to a pixel of slack on top of the requested spacing. This pass works on the
 * real polylines: each part slides down, then left, by the exact distance at
 * which it comes within the spacing of another part (or reaches the sheet
 * margin), until nothing moves. With spacing 0 parallel edges of neighbours
 * end up truly coincident, which is what common-line cutting needs; with a
 * spacing, neighbours end up exactly that far apart. Parts only ever move
 * toward the bottom-left and never closer than the spacing, so a valid nest
 * stays valid.
 */

/**
 * One part orientation's segments prepared for sliding along one axis.
 * `u` is the coordinate across the motion, `v` the coordinate along it (parts
 * move toward -v): sliding down uses (u, v) = (x, y), sliding left (y, x).
 * All coordinates are orientation-local; callers add the part's translation.
 */
interface DirGeom {
  uMin: number
  uMax: number
  vMin: number
  vMax: number
  /** Segments with u-extent, stored with u0 < u1. */
  n: number
  su0: Float64Array
  sv0: Float64Array
  su1: Float64Array
  sv1: Float64Array
  /** Which side of the segment the part's material is on: +1 = the +v side
   * (the segment faces the direction of travel), -1 = the -v side, 0 = unknown
   * (open profiles). */
  sm: Int8Array
  /** Uniform bins over [uMin, uMax]; each lists the segments overlapping it. */
  bins: number
  binInv: number
  binStart: Int32Array
  binItems: Int32Array
  /** Segments parallel to the motion (no u-extent): u, and their v range. */
  dn: number
  du: Float64Array
  dvLo: Float64Array
  dvHi: Float64Array
  /** Vertices where the outline passes from one u-side to the other, sorted by u. */
  tn: number
  tu: Float64Array
  tv: Float64Array
  /** Material side at each such vertex, as in `sm`. */
  tm: Int8Array
}

interface Shape {
  /** `inside`: +1 when material is to the left of the direction the points run
   * in, -1 to the right, 0 for open profiles. */
  polys: { pts: Pt[]; closed: boolean; inside: number }[]
  minX: number
  minY: number
  maxX: number
  maxY: number
  down: DirGeom | null
  left: DirGeom | null
  downGap: GapGeom | null
  leftGap: GapGeom | null
}

interface Item {
  shape: Shape
  tx: number
  ty: number
  sheet: number
  /** ItemGrid bookkeeping: registered cell range and last query that saw it. */
  cx0: number
  cy0: number
  cx1: number
  cy1: number
  seen: number
  /** Needs (re)settling: it or something next to it has moved. */
  dirty: boolean
  /** How often it has been settled so far. */
  visits: number
}

/**
 * Uniform grid over one sheet's parts (by bounding box) for neighbour lookups.
 * Cells are created as parts arrive, so the sheet can grow without bound.
 */
class ItemGrid {
  private readonly cells = new Map<number, Item[]>()
  private maxCx = 0
  private maxCy = 0
  private stamp = 0

  constructor(readonly cell: number) {}

  private at(v: number): number {
    return Math.max(0, Math.min(CELL_SPAN - 1, Math.floor(v / this.cell)))
  }

  insert(it: Item): void {
    it.cx0 = this.at(it.tx + it.shape.minX)
    it.cx1 = this.at(it.tx + it.shape.maxX)
    it.cy0 = this.at(it.ty + it.shape.minY)
    it.cy1 = this.at(it.ty + it.shape.maxY)
    if (it.cx1 > this.maxCx) this.maxCx = it.cx1
    if (it.cy1 > this.maxCy) this.maxCy = it.cy1
    for (let y = it.cy0; y <= it.cy1; y++) {
      for (let x = it.cx0; x <= it.cx1; x++) {
        const key = y * CELL_SPAN + x
        const c = this.cells.get(key)
        if (c) c.push(it)
        else this.cells.set(key, [it])
      }
    }
  }

  move(it: Item, tx: number, ty: number): void {
    this.remove(it)
    it.tx = tx
    it.ty = ty
    this.insert(it)
  }

  remove(it: Item): void {
    for (let y = it.cy0; y <= it.cy1; y++) {
      for (let x = it.cx0; x <= it.cx1; x++) {
        const c = this.cells.get(y * CELL_SPAN + x)!
        c[c.indexOf(it)] = c[c.length - 1]
        c.pop()
      }
    }
  }

  /** Every part whose bounding box may reach into the given box. */
  query(x0: number, y0: number, x1: number, y1: number): Item[] {
    const out: Item[] = []
    const stamp = ++this.stamp
    const cx1 = Math.min(this.at(x1), this.maxCx)
    const cy1 = Math.min(this.at(y1), this.maxCy)
    for (let y = this.at(y0); y <= cy1; y++) {
      for (let x = this.at(x0); x <= cx1; x++) {
        const c = this.cells.get(y * CELL_SPAN + x)
        if (!c) continue
        for (const it of c) {
          if (it.seen !== stamp) {
            it.seen = stamp
            out.push(it)
          }
        }
      }
    }
    return out
  }
}

/** Grid cells per axis an ItemGrid can address (cell keys are y * CELL_SPAN + x). */
const CELL_SPAN = 1 << 20

function buildDirGeom(shape: Shape, swap: boolean, eps: number): DirGeom {
  const su0: number[] = []
  const sv0: number[] = []
  const su1: number[] = []
  const sv1: number[] = []
  const du: number[] = []
  const dvLo: number[] = []
  const dvHi: number[] = []
  const sm: number[] = []
  const through: [number, number, number][] = []
  const U = (p: Pt) => (swap ? p.y : p.x)
  const V = (p: Pt) => (swap ? p.x : p.y)
  for (const { pts, closed, inside } of shape.polys) {
    const n = pts.length
    const segs = closed ? n : n - 1
    // Material is left of travel for inside = +1; in this frame "left" of a
    // segment running toward +u is +v when sliding down, -v when sliding left.
    const facing = swap ? -inside : inside
    for (let i = 0; i < segs; i++) {
      const a = pts[i]
      const b = pts[(i + 1) % n]
      const ua = U(a)
      const ub = U(b)
      if (Math.abs(ua - ub) <= eps) {
        du.push((ua + ub) / 2)
        dvLo.push(Math.min(V(a), V(b)))
        dvHi.push(Math.max(V(a), V(b)))
      } else if (ua < ub) {
        su0.push(ua), sv0.push(V(a)), su1.push(ub), sv1.push(V(b)), sm.push(facing)
      } else {
        su0.push(ub), sv0.push(V(b)), su1.push(ua), sv1.push(V(a)), sm.push(-facing)
      }
    }
    for (let i = closed ? 0 : 1; i < (closed ? n : n - 1); i++) {
      const u = U(pts[i])
      const p = U(pts[(i + n - 1) % n])
      const q = U(pts[(i + 1) % n])
      if (p < u - eps && q > u + eps) through.push([u, V(pts[i]), facing])
      else if (p > u + eps && q < u - eps) through.push([u, V(pts[i]), -facing])
    }
  }
  through.sort((a, b) => a[0] - b[0])

  const uMin = swap ? shape.minY : shape.minX
  const uMax = swap ? shape.maxY : shape.maxX
  const n = su0.length
  const span = uMax - uMin
  const bins = span > eps ? Math.max(1, Math.min(256, n)) : 1
  const binInv = span > eps ? bins / span : 0
  const binOf = (u: number) => Math.max(0, Math.min(bins - 1, Math.floor((u - uMin) * binInv)))
  const binStart = new Int32Array(bins + 1)
  for (let i = 0; i < n; i++) for (let k = binOf(su0[i]); k <= binOf(su1[i]); k++) binStart[k + 1]++
  for (let k = 0; k < bins; k++) binStart[k + 1] += binStart[k]
  const binItems = new Int32Array(binStart[bins])
  const fill = binStart.slice(0, bins)
  for (let i = 0; i < n; i++) for (let k = binOf(su0[i]); k <= binOf(su1[i]); k++) binItems[fill[k]++] = i

  return {
    uMin,
    uMax,
    vMin: swap ? shape.minX : shape.minY,
    vMax: swap ? shape.maxX : shape.maxY,
    n,
    su0: Float64Array.from(su0),
    sv0: Float64Array.from(sv0),
    su1: Float64Array.from(su1),
    sv1: Float64Array.from(sv1),
    sm: Int8Array.from(sm),
    bins,
    binInv,
    binStart,
    binItems,
    dn: du.length,
    du: Float64Array.from(du),
    dvLo: Float64Array.from(dvLo),
    dvHi: Float64Array.from(dvHi),
    tn: through.length,
    tu: Float64Array.from(through, (t) => t[0]),
    tv: Float64Array.from(through, (t) => t[1]),
    tm: Int8Array.from(through, (t) => t[2]),
  }
}

/** v of segment i of g at local u (u within the segment's range). */
function vAt(g: DirGeom, i: number, u: number): number {
  const t = (u - g.su0[i]) / (g.su1[i] - g.su0[i])
  return g.sv0[i] + (g.sv1[i] - g.sv0[i]) * (t < 0 ? 0 : t > 1 ? 1 : t)
}

/** First index in the sorted through-vertex list with tu >= u. */
function lowerBound(arr: Float64Array, n: number, u: number): number {
  let lo = 0
  let hi = n
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (arr[mid] < u) lo = mid + 1
    else hi = mid
  }
  return lo
}

/**
 * How far A can move toward -v before touching B, or `limit` (the distance
 * already known to be the most A can move) if B does not stop it sooner.
 * (au, av) / (bu, bv) are the parts' translations in this direction's (u, v)
 * frame.
 *
 * First contact between two outlines always involves a vertex, so comparing
 * every pair of segments over their shared u-range at its two ends is exact.
 * A pair only counts when the shared u-range has real width: outlines that
 * merely graze — a part sliding along a wall it already touches — do not block.
 * Segments parallel to the motion have no u-range of their own; they block
 * only where they meet the interior of a segment, or a vertex the other
 * outline passes straight through (so a lone line still lands on a flat edge
 * that happens to have a vertex right below it).
 *
 * Solid parts can only meet face to face: a leading face of A (material
 * behind it) against a trailing face of B (material ahead of it). Pairs facing
 * any other way are skipped — above all two coincident edges where A is the
 * one backing away, e.g. a frame sliding off a panel that rests against its
 * inner wall, which would otherwise read as a contact and pin both parts.
 */
function pairDist(
  ga: DirGeom,
  au: number,
  av: number,
  gb: DirGeom,
  bu: number,
  bv: number,
  eps: number,
  limit: number
): number {
  const lo = Math.max(ga.uMin + au, gb.uMin + bu)
  const hi = Math.min(ga.uMax + au, gb.uMax + bu)
  if (hi < lo - eps) return limit
  if (gb.vMin + bv >= ga.vMax + av - eps) return limit // B is entirely beyond A's far side
  const bTop = gb.vMax + bv
  if (ga.vMin + av - bTop >= limit) return limit // B is too far ahead to matter

  let best = limit
  // A segment of A sits `gMin`..`gMax` ahead of one of B over their shared range.
  const consider = (gMin: number, gMax: number): void => {
    if (gMin >= -eps) {
      if (gMin < best) best = gMin < 0 ? 0 : gMin
    } else if (gMax > eps) {
      best = 0 // already crossing: leave it alone
    }
  }
  const binLo = (g: DirGeom, u: number) => Math.max(0, Math.min(g.bins - 1, Math.floor((u - eps - g.uMin) * g.binInv)))
  const binHi = (g: DirGeom, u: number) => Math.max(0, Math.min(g.bins - 1, Math.floor((u + eps - g.uMin) * g.binInv)))

  // Segments of A against segments of B.
  for (let i = 0; i < ga.n && best > 0; i++) {
    const a0 = Math.max(ga.su0[i] + au, lo)
    const a1 = Math.min(ga.su1[i] + au, hi)
    if (a1 - a0 <= eps) continue
    if (ga.sm[i] < 0 || Math.min(ga.sv0[i], ga.sv1[i]) + av - bTop >= best) continue
    const k1 = binHi(gb, a1 - bu)
    for (let k = binLo(gb, a0 - bu); k <= k1; k++) {
      for (let s = gb.binStart[k]; s < gb.binStart[k + 1]; s++) {
        const j = gb.binItems[s]
        if (gb.sm[j] > 0) continue
        const l = Math.max(a0, gb.su0[j] + bu)
        const h = Math.min(a1, gb.su1[j] + bu)
        if (h - l <= eps) continue
        const gl = vAt(ga, i, l - au) + av - (vAt(gb, j, l - bu) + bv)
        const gh = vAt(ga, i, h - au) + av - (vAt(gb, j, h - bu) + bv)
        consider(Math.min(gl, gh), Math.max(gl, gh))
      }
    }
  }
  // Motion-parallel segments of A against B.
  for (let i = 0; i < ga.dn && best > 0; i++) {
    const c = ga.du[i] + au
    if (c < lo - eps || c > hi + eps) continue
    const aLo = ga.dvLo[i] + av
    const aHi = ga.dvHi[i] + av
    const cb = c - bu
    const k1 = binHi(gb, cb)
    for (let k = binLo(gb, cb); k <= k1; k++) {
      for (let s = gb.binStart[k]; s < gb.binStart[k + 1]; s++) {
        const j = gb.binItems[s]
        if (gb.sm[j] > 0 || cb <= gb.su0[j] + eps || cb >= gb.su1[j] - eps) continue
        const vb = vAt(gb, j, cb) + bv
        consider(aLo - vb, aHi - vb)
      }
    }
    for (let t = lowerBound(gb.tu, gb.tn, cb - eps); t < gb.tn && gb.tu[t] <= cb + eps; t++) {
      if (gb.tm[t] > 0) continue
      const vb = gb.tv[t] + bv
      consider(aLo - vb, aHi - vb)
    }
  }
  // Motion-parallel segments of B against A.
  for (let j = 0; j < gb.dn && best > 0; j++) {
    const c = gb.du[j] + bu
    if (c < lo - eps || c > hi + eps) continue
    const bLo = gb.dvLo[j] + bv
    const bHi = gb.dvHi[j] + bv
    const ca = c - au
    const k1 = binHi(ga, ca)
    for (let k = binLo(ga, ca); k <= k1; k++) {
      for (let s = ga.binStart[k]; s < ga.binStart[k + 1]; s++) {
        const i = ga.binItems[s]
        if (ga.sm[i] < 0 || ca <= ga.su0[i] + eps || ca >= ga.su1[i] - eps) continue
        const va = vAt(ga, i, ca) + av
        consider(va - bHi, va - bLo)
      }
    }
    for (let t = lowerBound(ga.tu, ga.tn, ca - eps); t < ga.tn && ga.tu[t] <= ca + eps; t++) {
      if (ga.tm[t] < 0) continue
      const va = ga.tv[t] + av
      consider(va - bHi, va - bLo)
    }
  }
  return best
}

/** A set of segments in a (u, v) frame, stored with u0 <= u1 and binned by u. */
interface SegSet {
  n: number
  su0: Float64Array
  sv0: Float64Array
  su1: Float64Array
  sv1: Float64Array
  uMin: number
  bins: number
  binInv: number
  binStart: Int32Array
  binItems: Int32Array
  /** Lowest and highest v of the segments in each bin. */
  binVMin: Float64Array
  binVMax: Float64Array
}

function buildSegSet(segs: number[][], uMin: number, uMax: number): SegSet {
  const n = segs.length
  const span = uMax - uMin
  const bins = span > 0 ? Math.max(1, Math.min(256, n)) : 1
  const binInv = span > 0 ? bins / span : 0
  const binOf = (u: number) => Math.max(0, Math.min(bins - 1, Math.floor((u - uMin) * binInv)))
  const binStart = new Int32Array(bins + 1)
  for (const g of segs) for (let k = binOf(g[0]); k <= binOf(g[2]); k++) binStart[k + 1]++
  for (let k = 0; k < bins; k++) binStart[k + 1] += binStart[k]
  const binItems = new Int32Array(binStart[bins])
  const fill = binStart.slice(0, bins)
  const binVMin = new Float64Array(bins).fill(Infinity)
  const binVMax = new Float64Array(bins).fill(-Infinity)
  segs.forEach((g, i) => {
    for (let k = binOf(g[0]); k <= binOf(g[2]); k++) {
      binItems[fill[k]++] = i
      binVMin[k] = Math.min(binVMin[k], g[1], g[3])
      binVMax[k] = Math.max(binVMax[k], g[1], g[3])
    }
  })
  return {
    n,
    su0: Float64Array.from(segs, (g) => g[0]),
    sv0: Float64Array.from(segs, (g) => g[1]),
    su1: Float64Array.from(segs, (g) => g[2]),
    sv1: Float64Array.from(segs, (g) => g[3]),
    uMin,
    bins,
    binInv,
    binStart,
    binItems,
    binVMin,
    binVMax,
  }
}

/**
 * One part orientation prepared for sliding with a clearance, in the (u, v)
 * frame of DirGeom. Solid parts close in on each other face to face, so the
 * outline is split by which way it faces: `lead` is what can run into
 * something as the part moves toward -v (segments with material behind them,
 * and the vertices at their ends), `trail` what something arriving from +v can
 * run into. Segments parallel to the motion and open profiles, which face
 * neither way, are in both.
 */
interface GapGeom {
  uMin: number
  uMax: number
  vMin: number
  vMax: number
  lead: SegSet
  trail: SegSet
  /** Vertices of each side, sorted by v ascending. */
  leadN: number
  leadU: Float64Array
  leadV: Float64Array
  trailN: number
  trailU: Float64Array
  trailV: Float64Array
}

function buildGapGeom(shape: Shape, swap: boolean, eps: number): GapGeom {
  const lead: number[][] = []
  const trail: number[][] = []
  const leadPts: number[][] = []
  const trailPts: number[][] = []
  const U = (p: Pt) => (swap ? p.y : p.x)
  const V = (p: Pt) => (swap ? p.x : p.y)
  for (const { pts, closed, inside } of shape.polys) {
    const n = pts.length
    const segs = closed ? n : n - 1
    const facing = swap ? -inside : inside // as in buildDirGeom
    // Which way each segment faces: +1 leading, -1 trailing, 0 both.
    const side: number[] = []
    for (let i = 0; i < segs; i++) {
      const a = pts[i]
      const b = pts[(i + 1) % n]
      const du = U(b) - U(a)
      const m = Math.abs(du) <= eps ? 0 : du > 0 ? facing : -facing
      side.push(m)
      const seg = du >= 0 ? [U(a), V(a), U(b), V(b)] : [U(b), V(b), U(a), V(a)]
      if (m >= 0) lead.push(seg)
      if (m <= 0) trail.push(seg)
    }
    for (let i = 0; i < n; i++) {
      // The segments meeting at vertex i (an open profile's ends have one).
      const before = closed || i > 0 ? side[(i + segs - 1) % segs] : side[0]
      const after = closed || i < segs ? side[i % segs] : side[segs - 1]
      if (before >= 0 || after >= 0) leadPts.push([U(pts[i]), V(pts[i])])
      if (before <= 0 || after <= 0) trailPts.push([U(pts[i]), V(pts[i])])
    }
  }
  const uMin = swap ? shape.minY : shape.minX
  const uMax = swap ? shape.maxY : shape.maxX
  leadPts.sort((a, b) => a[1] - b[1])
  trailPts.sort((a, b) => a[1] - b[1])
  return {
    uMin,
    uMax,
    vMin: swap ? shape.minX : shape.minY,
    vMax: swap ? shape.maxX : shape.maxY,
    lead: buildSegSet(lead, uMin, uMax),
    trail: buildSegSet(trail, uMin, uMax),
    leadN: leadPts.length,
    leadU: Float64Array.from(leadPts, (p) => p[0]),
    leadV: Float64Array.from(leadPts, (p) => p[1]),
    trailN: trailPts.length,
    trailU: Float64Array.from(trailPts, (p) => p[0]),
    trailV: Float64Array.from(trailPts, (p) => p[1]),
  }
}

/**
 * Work limits. One down-and-left slide already puts a part in exact contact;
 * the repeats let it follow a neighbour that moved away and settle further
 * along slanted or round contacts. That last part converges slowly (a disc
 * rolling into a pocket takes ever smaller steps), so it is cut off: at most
 * MAX_ROUNDS slides each time a part is settled, MAX_VISITS times per part.
 */
const MAX_ROUNDS = 3
const MAX_VISITS = 6

/** Vertices per part and side tried by a pairDistGap() probe. */
const PROBE_VERTICES = 6

// capsuleSpan() result: the v-interval, valid when it returned true.
let spanLo = 0
let spanHi = 0

/**
 * The v-range, at coordinate u, of all points within r of the segment
 * (u0, v0)-(u1, v1), u0 <= u1 — a capsule: the segment swept sideways by r,
 * plus a disc at each end. False if the line u misses it.
 */
function capsuleSpan(u: number, u0: number, v0: number, u1: number, v1: number, r: number): boolean {
  let lo = Infinity
  let hi = -Infinity
  let d = u - u0
  if (d > -r && d < r) {
    const h = Math.sqrt(r * r - d * d)
    lo = v0 - h
    hi = v0 + h
  }
  d = u - u1
  if (d > -r && d < r) {
    const h = Math.sqrt(r * r - d * d)
    if (v1 - h < lo) lo = v1 - h
    if (v1 + h > hi) hi = v1 + h
  }
  const du = u1 - u0
  const dv = v1 - v0
  const len = Math.hypot(du, dv)
  if (len > 0) {
    // Points of the swept band are e0 + s*(du, dv) + w*n with s in [0, 1],
    // w in [-r, r] and n = (-dv, du) / len. At a given u that pins s to w.
    const tu = du / len
    const tv = dv / len
    let w0 = -r
    let w1 = r
    if (tv === 0) {
      if (u < u0 || u > u1) w0 = 1, (w1 = -1)
    } else if (tu === 0) {
      // Segment parallel to the motion: the band is u0 +- r wide, v0..v1 long.
      if (u - u0 > -r && u - u0 < r) {
        const a = Math.min(v0, v1)
        const b = Math.max(v0, v1)
        if (a < lo) lo = a
        if (b > hi) hi = b
      }
      w0 = 1
      w1 = -1
    } else {
      const wa = (u0 - u) / tv
      const wb = (u1 - u) / tv
      w0 = Math.max(w0, Math.min(wa, wb))
      w1 = Math.min(w1, Math.max(wa, wb))
    }
    if (w0 <= w1) {
      const base = v0 + ((u - u0) * tv) / tu
      if (base + w0 / tu < lo) lo = base + w0 / tu
      if (base + w1 / tu > hi) hi = base + w1 / tu
    }
  }
  if (lo > hi) return false
  spanLo = lo
  spanHi = hi
  return true
}

/**
 * Like pairDist(), but with a clearance: how far A can move toward -v before
 * some point of it comes within `gap` of B, or `limit`.
 *
 * The closest approach of two outlines always involves a vertex of one of
 * them, so it is enough to slide every vertex of A against the gap-wide
 * capsule around every segment of B, and every segment capsule of A against
 * every vertex of B. Whether a capsule is in the way at all is decided on one
 * a hair thinner (gap - eps): a part already sitting exactly `gap` beside a
 * wall grazes the full capsule along its whole length and must still be free
 * to slide along it. The stopping distance itself uses the full gap.
 *
 * With `probe` only the few nearest vertices of each part are tried. The
 * result is then just an upper bound, but a cheap and usually tight one, which
 * lets the full run that follows stop almost at once.
 */
function pairDistGap(
  ga: GapGeom,
  au: number,
  av: number,
  gb: GapGeom,
  bu: number,
  bv: number,
  gap: number,
  eps: number,
  limit: number,
  probe: boolean
): number {
  if (Math.min(ga.uMax + au, gb.uMax + bu) < Math.max(ga.uMin + au, gb.uMin + bu) - gap) return limit
  if (gb.vMin + bv >= ga.vMax + av + gap) return limit // B is entirely beyond A's far side
  if (ga.vMin + av - (gb.vMax + bv) - gap >= limit) return limit // B is too far ahead to matter
  const thin = gap - eps
  let best = limit

  // `count` vertices of one part against the other's capsules. `moving`: the
  // vertices are A's, descending onto B; otherwise B's, with A's capsules
  // descending onto them.
  const sweep = (
    count: number,
    ptU: Float64Array,
    ptV: Float64Array,
    pu0: number,
    pv0: number,
    gs: SegSet,
    su: number,
    sv: number,
    sVMin: number,
    sVMax: number,
    sUMin: number,
    sUMax: number,
    moving: boolean
  ): void => {
    const uLo = sUMin - gap
    const uHi = sUMax + gap
    // Nearest vertices first (A's lowest, B's highest): they find the contact
    // early, and once the rest are too far to beat it the scan stops.
    let tries = probe ? PROBE_VERTICES : Infinity
    for (let n = 0; n < count && best > 0 && tries > 0; n++) {
      const i = moving ? n : count - 1 - n
      const pv = ptV[i] + pv0
      if ((moving ? pv - sVMax : sVMin - pv) - gap >= best) break
      const pu = ptU[i] + pu0
      if (pu <= uLo || pu >= uHi) continue
      tries--
      // A probe only looks straight ahead of the vertex, not a gap to either side.
      const lu = pu - su
      const side = probe ? 0 : gap
      const k0 = Math.max(0, Math.min(gs.bins - 1, Math.floor((lu - side - gs.uMin) * gs.binInv)))
      const k1 = Math.max(0, Math.min(gs.bins - 1, Math.floor((lu + side - gs.uMin) * gs.binInv)))
      for (let k = k0; k <= k1; k++) {
        // Nothing in this bin is near enough to stop the vertex sooner.
        if ((moving ? pv - (gs.binVMax[k] + sv) : gs.binVMin[k] + sv - pv) - gap >= best) continue
        for (let t = gs.binStart[k]; t < gs.binStart[k + 1]; t++) {
          const j = gs.binItems[t]
          const u0 = gs.su0[j] + su
          const u1 = gs.su1[j] + su
          if (pu <= u0 - gap || pu >= u1 + gap) continue
          const v0 = gs.sv0[j] + sv
          const v1 = gs.sv1[j] + sv
          // Too far ahead to beat the best so far, or already behind the vertex.
          const ahead = moving ? pv - Math.max(v0, v1) : Math.min(v0, v1) - pv
          const behind = moving ? Math.min(v0, v1) - pv : pv - Math.max(v0, v1)
          if (ahead - gap >= best || behind - gap >= 0) continue
          if (!capsuleSpan(pu, u0, v0, u1, v1, thin)) continue
          // The vertex is inside the thin capsule for travel in (enter, leave).
          const enter = moving ? pv - spanHi : spanLo - pv
          const leave = moving ? pv - spanLo : spanHi - pv
          if (leave <= eps) continue // already past it
          if (enter < -eps) {
            best = 0 // closer than the gap already: leave it alone
            return
          }
          capsuleSpan(pu, u0, v0, u1, v1, gap)
          const d = moving ? pv - spanHi : spanLo - pv
          if (d < best) best = d < 0 ? 0 : d
        }
      }
    }
  }
  const aU0 = ga.uMin + au
  const aU1 = ga.uMax + au
  const bU0 = gb.uMin + bu
  const bU1 = gb.uMax + bu
  sweep(ga.leadN, ga.leadU, ga.leadV, au, av, gb.trail, bu, bv, gb.vMin + bv, gb.vMax + bv, bU0, bU1, true)
  sweep(gb.trailN, gb.trailU, gb.trailV, bu, bv, ga.lead, au, av, ga.vMin + av, ga.vMax + av, aU0, aU1, false)
  return best
}

function buildShape(part: NestPart, theta: number, mirror: boolean): Shape {
  const c = cos(theta)
  const s = sin(theta)
  const shape: Shape = { polys: [], minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity, down: null, left: null, downGap: null, leftGap: null }
  const add = (src: Pt[], closed: boolean): Pt[] => {
    const pts = src.map((pt) => {
      const px = mirror ? -pt.x : pt.x
      const x = px * c - pt.y * s
      const y = px * s + pt.y * c
      if (x < shape.minX) shape.minX = x
      if (y < shape.minY) shape.minY = y
      if (x > shape.maxX) shape.maxX = x
      if (y > shape.maxY) shape.maxY = y
      return { x, y }
    })
    shape.polys.push({ pts, closed, inside: 0 })
    return pts
  }
  const rings = part.rings.map((r) => add(r, true))
  for (const o of part.opens) add(o, false)
  // Even-odd fill, as the nester rasterizes it: a ring inside an even number of
  // the part's other rings bounds material on its inside, otherwise it is a hole.
  rings.forEach((ring, i) => {
    const area = polygonArea(ring)
    if (area === 0) return
    let depth = 0
    rings.forEach((other, j) => {
      if (j !== i && pointInPolygon(ring[0], other)) depth++
    })
    shape.polys[i].inside = (area > 0 ? 1 : -1) * (depth % 2 === 0 ? 1 : -1)
  })
  return shape
}

/**
 * Placed parts as exact geometry, sheet by sheet, with the two operations the
 * nester needs: add a part, and slide a part down and left until it is exactly
 * `gap` from a neighbour (touching it, for gap 0) or reaches the sheet margin.
 */
export class ExactLayout {
  private readonly partById: Map<number, NestPart>
  private readonly shapes = new Map<string, Shape>()
  private readonly grids = new Map<number, ItemGrid>()
  /** A spacing too small to tell from float noise is treated as touching. */
  private readonly spaced: boolean
  private readonly pad: number

  /**
   * `eps`: tolerance, far above float noise at the drawing's scale and far
   * below anything real. `cell`: neighbour-grid cell size, about one part.
   */
  constructor(
    parts: NestPart[],
    private readonly margin: number,
    private readonly gap: number,
    readonly eps: number,
    private readonly cell: number
  ) {
    this.partById = new Map(parts.map((p) => [p.id, p]))
    this.spaced = gap > 100 * eps
    this.pad = this.spaced ? gap : 0
  }

  /** Register a placed part; null if it has no geometry. */
  add(pl: Placement): ExactItem | null {
    const part = this.partById.get(pl.partId)
    if (!part) return null
    const key = `${pl.partId}|${pl.theta}|${pl.mirror}`
    let shape = this.shapes.get(key)
    if (!shape) this.shapes.set(key, (shape = buildShape(part, pl.theta, pl.mirror)))
    if (!Number.isFinite(shape.minX)) return null
    const item: Item = { shape, tx: pl.tx, ty: pl.ty, sheet: pl.sheet, cx0: 0, cy0: 0, cx1: 0, cy1: 0, seen: 0, dirty: true, visits: 0 }
    let grid = this.grids.get(pl.sheet)
    if (!grid) this.grids.set(pl.sheet, (grid = new ItemGrid(this.cell)))
    grid.insert(item)
    return item
  }

  /** Take a part out again. */
  remove(item: ExactItem): void {
    this.grids.get(item.sheet)!.remove(item as Item)
  }

  /**
   * Distance `a` can slide along one axis. Only parts within reach can stop
   * it, so look at the nearby ones first and widen the search only while
   * nothing closer than the search reach has turned up.
   */
  slide(a: Item, leftward: boolean): number {
    const { eps, gap, pad } = this
    const grid = this.grids.get(a.sheet)!
    const s = a.shape
    const au = leftward ? a.ty : a.tx
    const av = leftward ? a.tx : a.ty
    let d = av + (leftward ? s.minX : s.minY) - this.margin
    for (let reach = grid.cell; d > eps; reach *= 4) {
      const r = Math.min(reach, d)
      // Everything that could come within the spacing while moving r.
      const near = grid.query(
        a.tx + s.minX - pad - (leftward ? r : 0),
        a.ty + s.minY - pad - (leftward ? 0 : r),
        a.tx + s.maxX + pad,
        a.ty + s.maxY + pad
      )
      if (this.spaced) {
        const ga = leftward ? (s.leftGap ??= buildGapGeom(s, true, eps)) : (s.downGap ??= buildGapGeom(s, false, eps))
        const geom = (b: Item): GapGeom =>
          leftward ? (b.shape.leftGap ??= buildGapGeom(b.shape, true, eps)) : (b.shape.downGap ??= buildGapGeom(b.shape, false, eps))
        // A cheap probe of every neighbour first: a tight bound lets the full
        // run stop almost at once.
        for (const b of near) {
          if (b !== a && d > eps) d = pairDistGap(ga, au, av, geom(b), leftward ? b.ty : b.tx, leftward ? b.tx : b.ty, gap, eps, d, true)
        }
        for (const b of near) {
          if (b === a) continue
          d = pairDistGap(ga, au, av, geom(b), leftward ? b.ty : b.tx, leftward ? b.tx : b.ty, gap, eps, d, false)
          if (d <= eps) break
        }
      } else {
        const ga = leftward ? (s.left ??= buildDirGeom(s, true, eps)) : (s.down ??= buildDirGeom(s, false, eps))
        for (const b of near) {
          if (b === a) continue
          const gb = leftward ? (b.shape.left ??= buildDirGeom(b.shape, true, eps)) : (b.shape.down ??= buildDirGeom(b.shape, false, eps))
          d = pairDist(ga, au, av, gb, leftward ? b.ty : b.tx, leftward ? b.tx : b.ty, eps, d)
          if (d <= eps) break
        }
      }
      if (d <= r) break
    }
    return d
  }

  /**
   * Move a part. With `wake`, whatever was resting against it (and whatever it
   * now rests against) is marked for another look: moving a part frees its
   * neighbours.
   */
  moveTo(a: Item, tx: number, ty: number, wake: boolean): void {
    const grid = this.grids.get(a.sheet)!
    const reach = this.pad + this.eps
    const mark = (): void => {
      const s = a.shape
      for (const b of grid.query(a.tx + s.minX - reach, a.ty + s.minY - reach, a.tx + s.maxX + reach, a.ty + s.maxY + reach)) {
        if (b.visits < MAX_VISITS) b.dirty = true
      }
    }
    if (wake) mark()
    grid.move(a, tx, ty)
    if (wake) mark()
  }

  /** Slide one part down and left until it rests, leaving the others alone. */
  settle(item: ExactItem, wake = false): void {
    const a = item as Item
    for (let round = 0; round < MAX_ROUNDS; round++) {
      const dy = this.slide(a, false)
      if (dy > this.eps) this.moveTo(a, a.tx, a.ty - dy, wake)
      const dx = this.slide(a, true)
      if (dx > this.eps) this.moveTo(a, a.tx - dx, a.ty, wake)
      if (dy <= this.eps && dx <= this.eps) break
    }
  }
}

/** A placed part inside an ExactLayout; tx/ty are its current translation. */
export type ExactItem = Pick<Item, 'tx' | 'ty' | 'sheet'>

export interface CompactResult {
  /** Same order as the input placements, with tx/ty moved. */
  placements: Placement[]
  /** Per sheet: the far corner of the bounding box of everything on it. */
  extents: { maxX: number; maxY: number }[]
}

/**
 * Slide every placed part down and left until it is exactly `gap` from a
 * neighbour (touching it, for gap 0) or reaches the sheet margin. `placements`
 * must be a valid nest: no overlaps, nothing closer than `gap`.
 */
export function compactPlacements(parts: NestPart[], placements: Placement[], margin: number, gap = 0): CompactResult {
  // Size the tolerance and the neighbour grid from what is actually placed.
  const partById = new Map(parts.map((p) => [p.id, p]))
  let extent = 1
  let size = 0
  let count = 0
  for (const pl of placements) {
    const part = partById.get(pl.partId)
    if (!part) continue
    const reach = Math.hypot(part.width, part.height)
    extent = Math.max(extent, Math.abs(pl.tx) + reach, Math.abs(pl.ty) + reach)
    size += (part.width + part.height) / 2
    count++
  }
  const layout = new ExactLayout(parts, margin, gap, extent * 1e-9, Math.max(size / Math.max(count, 1), extent / 256, 1e-9))
  const items = placements.map((pl) => layout.add(pl) as Item | null)
  let sheetCount = 0
  for (const pl of placements) sheetCount = Math.max(sheetCount, pl.sheet + 1)

  for (let si = 0; si < sheetCount; si++) {
    const sheet = items.filter((it): it is Item => it != null && it.sheet === si)
    // Bottom-left parts settle first so the ones resting on them follow in the
    // same pass; later passes pick up parts that were held by one settled after
    // them (e.g. an arch over a part that then dropped). Parts nowhere near a
    // change are left alone.
    for (let pass = 0; pass < 64; pass++) {
      const todo = sheet.filter((a) => a.dirty)
      if (todo.length === 0) break
      todo.sort((a, b) => a.ty + a.shape.minY - (b.ty + b.shape.minY) || a.tx + a.shape.minX - (b.tx + b.shape.minX))
      for (const a of todo) {
        a.visits++
        layout.settle(a, true)
        // Settled as far as it goes for now; a neighbour moving wakes it again.
        a.dirty = false
      }
    }
  }

  const extents = Array.from({ length: sheetCount }, () => ({ maxX: 0, maxY: 0 }))
  for (const it of items) {
    if (!it) continue
    const e = extents[it.sheet]
    e.maxX = Math.max(e.maxX, it.tx + it.shape.maxX)
    e.maxY = Math.max(e.maxY, it.ty + it.shape.maxY)
  }
  return {
    placements: placements.map((pl, i) => {
      const it = items[i]
      return it ? { ...pl, tx: it.tx, ty: it.ty } : pl
    }),
    extents,
  }
}
