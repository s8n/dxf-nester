import { pointInPolygon, polygonArea } from '../geom'
import type { Pt } from '../geom'
import type { NestPart, Placement } from './nester'

/**
 * Exact-geometry compaction for zero-gap nests.
 *
 * The raster nester places parts on a pixel grid with conservative masks, so
 * neighbours end up anywhere from 0 to ~1 px apart instead of touching. This
 * pass works on the real polylines: each part slides down, then left, by the
 * exact distance to first contact with another part or the sheet edge, until
 * nothing moves. Parallel edges of neighbours end up truly coincident, which
 * is what common-line cutting needs. Parts only ever move toward the
 * bottom-left and never past a contact, so a valid nest stays valid.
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
}

/** Uniform grid over one sheet's parts (by bounding box) for neighbour lookups. */
class ItemGrid {
  readonly cell: number
  private readonly nx: number
  private readonly ny: number
  private readonly cells: Item[][]
  private stamp = 0

  constructor(items: Item[]) {
    let maxX = 1
    let maxY = 1
    let size = 0
    for (const it of items) {
      maxX = Math.max(maxX, it.tx + it.shape.maxX)
      maxY = Math.max(maxY, it.ty + it.shape.maxY)
      size += it.shape.maxX - it.shape.minX + it.shape.maxY - it.shape.minY
    }
    // About one average part per cell, capped so huge sheets of tiny parts stay cheap.
    this.cell = Math.max(size / (2 * Math.max(items.length, 1)), Math.max(maxX, maxY) / 256, 1e-9)
    this.nx = Math.floor(maxX / this.cell) + 1
    this.ny = Math.floor(maxY / this.cell) + 1
    this.cells = Array.from({ length: this.nx * this.ny }, () => [])
    for (const it of items) this.insert(it)
  }

  private cx(x: number): number {
    return Math.max(0, Math.min(this.nx - 1, Math.floor(x / this.cell)))
  }

  private cy(y: number): number {
    return Math.max(0, Math.min(this.ny - 1, Math.floor(y / this.cell)))
  }

  private insert(it: Item): void {
    it.cx0 = this.cx(it.tx + it.shape.minX)
    it.cx1 = this.cx(it.tx + it.shape.maxX)
    it.cy0 = this.cy(it.ty + it.shape.minY)
    it.cy1 = this.cy(it.ty + it.shape.maxY)
    for (let y = it.cy0; y <= it.cy1; y++) for (let x = it.cx0; x <= it.cx1; x++) this.cells[y * this.nx + x].push(it)
  }

  move(it: Item, tx: number, ty: number): void {
    for (let y = it.cy0; y <= it.cy1; y++) {
      for (let x = it.cx0; x <= it.cx1; x++) {
        const c = this.cells[y * this.nx + x]
        c[c.indexOf(it)] = c[c.length - 1]
        c.pop()
      }
    }
    it.tx = tx
    it.ty = ty
    this.insert(it)
  }

  /** Every part whose bounding box may reach into the given box. */
  query(x0: number, y0: number, x1: number, y1: number): Item[] {
    const out: Item[] = []
    const stamp = ++this.stamp
    const cx1 = this.cx(x1)
    const cy1 = this.cy(y1)
    for (let y = this.cy(y0); y <= cy1; y++) {
      for (let x = this.cx(x0); x <= cx1; x++) {
        for (const it of this.cells[y * this.nx + x]) {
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

function buildShape(part: NestPart, theta: number, mirror: boolean): Shape {
  const c = Math.cos(theta)
  const s = Math.sin(theta)
  const shape: Shape = { polys: [], minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity, down: null, left: null }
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

export interface CompactResult {
  /** Same order as the input placements, with tx/ty moved. */
  placements: Placement[]
  /** Per sheet: the far corner of the bounding box of everything on it. */
  extents: { maxX: number; maxY: number }[]
}

/**
 * Slide every placed part down and left until it touches a neighbour or the
 * sheet margin. `placements` must be a valid (non-overlapping) nest.
 */
export function compactPlacements(parts: NestPart[], placements: Placement[], margin: number): CompactResult {
  const partById = new Map(parts.map((p) => [p.id, p]))
  const shapes = new Map<string, Shape>()
  const items: (Item | null)[] = placements.map((pl) => {
    const part = partById.get(pl.partId)
    if (!part) return null
    const key = `${pl.partId}|${pl.theta}|${pl.mirror}`
    let shape = shapes.get(key)
    if (!shape) shapes.set(key, (shape = buildShape(part, pl.theta, pl.mirror)))
    return Number.isFinite(shape.minX)
      ? { shape, tx: pl.tx, ty: pl.ty, sheet: pl.sheet, cx0: 0, cy0: 0, cx1: 0, cy1: 0, seen: 0 }
      : null
  })

  // Tolerance: far above float noise at this drawing's scale, far below anything real.
  let extent = 1
  let sheetCount = 0
  for (const it of items) {
    if (!it) continue
    extent = Math.max(extent, Math.abs(it.tx + it.shape.maxX), Math.abs(it.ty + it.shape.maxY))
    sheetCount = Math.max(sheetCount, it.sheet + 1)
  }
  const eps = extent * 1e-9

  const down = (s: Shape): DirGeom => (s.down ??= buildDirGeom(s, false, eps))
  const left = (s: Shape): DirGeom => (s.left ??= buildDirGeom(s, true, eps))

  for (let si = 0; si < sheetCount; si++) {
    const sheet = items.filter((it): it is Item => it != null && it.sheet === si)
    const grid = new ItemGrid(sheet)
    // Distance `a` can slide along one axis. Only parts within reach can stop
    // it, so look at the nearby ones first and widen the search only while
    // nothing closer than the search reach has turned up.
    const slide = (a: Item, leftward: boolean): number => {
      const ga = leftward ? left(a.shape) : down(a.shape)
      const au = leftward ? a.ty : a.tx
      const av = leftward ? a.tx : a.ty
      let d = av + ga.vMin - margin
      for (let reach = grid.cell; d > eps; reach *= 4) {
        const r = Math.min(reach, d)
        const near = leftward
          ? grid.query(a.tx + a.shape.minX - r, a.ty + a.shape.minY, a.tx + a.shape.maxX, a.ty + a.shape.maxY)
          : grid.query(a.tx + a.shape.minX, a.ty + a.shape.minY - r, a.tx + a.shape.maxX, a.ty + a.shape.maxY)
        for (const b of near) {
          if (b === a) continue
          if (leftward) d = pairDist(ga, au, av, left(b.shape), b.ty, b.tx, eps, d)
          else d = pairDist(ga, au, av, down(b.shape), b.tx, b.ty, eps, d)
          if (d <= eps) break
        }
        if (d <= r) break
      }
      return d
    }
    // Bottom-left parts settle first so the ones resting on them follow in the
    // same pass; later passes pick up parts that were held by one settled after
    // them (e.g. an arch over a part that then dropped).
    for (let pass = 0; pass < 16; pass++) {
      let moved = false
      sheet.sort((a, b) => a.ty + a.shape.minY - (b.ty + b.shape.minY) || a.tx + a.shape.minX - (b.tx + b.shape.minX))
      for (const a of sheet) {
        for (let round = 0; round < 8; round++) {
          const dy = slide(a, false)
          if (dy > eps) grid.move(a, a.tx, a.ty - dy)
          const dx = slide(a, true)
          if (dx > eps) grid.move(a, a.tx - dx, a.ty)
          if (dy <= eps && dx <= eps) break
          moved = true
        }
      }
      if (!moved) break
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
