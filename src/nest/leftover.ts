// What a nest leaves behind, and how much cut line its parts share: the two
// measures layouts are compared by once parts placed and material used are
// equal (see "Optimization goal" in the README). Depends on geometry only, so
// the benchmark can apply it to the result of any version of the nester.
import { cos, sin } from './trig'
import type { Pt } from '../geom'
import { rasterize } from './raster'

/** A part as these measures need it. */
export interface PlacedShape {
  rings: Pt[][]
}

/** Where a part sits: sheet-local world = R(theta) * Mirror(local) + (tx, ty). */
export interface PlacedAt {
  partId: number
  sheet: number
  theta: number
  mirror: boolean
  tx: number
  ty: number
}

/** A rectangle of free stock worth keeping, in sheet units. */
export interface LeftoverPiece {
  sheet: number
  x: number
  y: number
  w: number
  h: number
  /** 0..1: how much of its area counts, given how narrow it is (see LeftoverRules.minWidth). */
  weight: number
}

export interface Leftover {
  pieces: LeftoverPiece[]
  /** Sum of the pieces' areas. */
  area: number
  /** Sum of the pieces' areas times their weights: what the leftover is worth. */
  worth: number
  /**
   * What layouts are ranked by: per piece its weighted share `s` of one stock
   * rectangle, as s^exponent, summed (see LeftoverRules.exponent).
   */
  score: number
}

/** What counts as leftover worth keeping, and how pieces compare. */
export interface LeftoverRules {
  /** A piece under this share of the stock's area is scrap (a piece of exactly
   * this share counts). */
  minShare: number
  /**
   * A piece narrower than this share of the stock's short side is scrap too,
   * however long it is. From there its area counts for more the wider it is,
   * in full from WIDTH_FULL times this. A long strip is fine; a thin one is not.
   */
  minWidth: number
  /**
   * How much a big piece is preferred over the same area in small ones: 1 =
   * not at all (the most leftover in total wins); 1.5 = area on a piece of
   * 30 % of a sheet counts about 2.4 times what it does on one of 5 %, and
   * merging two pieces of 20 % is worth giving up a fifth of their area.
   */
  exponent: number
}

export const DEFAULT_LEFTOVER_RULES: LeftoverRules = { minShare: 0.03, minWidth: 0.1, exponent: 1.5 }

/** A piece counts in full from this many times LeftoverRules.minWidth. */
const WIDTH_FULL = 1.5

/** Cells along the longer side of the grid the free space is measured on. */
const GRID = 256
/** Most pieces looked for per sheet. */
const MAX_PIECES = 16

function placedRings(shape: PlacedShape, pl: PlacedAt): Pt[][] {
  const c = cos(pl.theta)
  const s = sin(pl.theta)
  return shape.rings.map((ring) =>
    ring.map((p) => {
      const x = pl.mirror ? -p.x : p.x
      return { x: x * c - p.y * s + pl.tx, y: x * s + p.y * c + pl.ty }
    })
  )
}

/**
 * The reusable leftover of one stock rectangle (a sheet, or the used part of a
 * strip): the free space, windows inside parts included, taken apart into
 * rectangles, the most valuable first. A rectangle counts if it is at least
 * rules.minShare of the stock by area and wider than rules.minWidth of the
 * stock's short side; everything else is scrap and counts for nothing.
 * Measured on a coarse grid, on the safe side: a cell a part touches is not
 * free.
 */
export function stockLeftover(rings: Pt[][][], stockW: number, stockH: number, rules: LeftoverRules, sheet = 0): LeftoverPiece[] {
  if (!(stockW > 0) || !(stockH > 0)) return []
  const cell = Math.max(stockW, stockH) / GRID
  const gw = Math.max(1, Math.round(stockW / cell))
  const gh = Math.max(1, Math.round(stockH / cell))
  const cx = stockW / gw
  const cy = stockH / gh
  const occ = new Uint8Array(gw * gh)
  for (const part of rings) {
    let x0 = Infinity
    let y0 = Infinity
    let x1 = -Infinity
    let y1 = -Infinity
    for (const ring of part) {
      for (const p of ring) {
        x0 = Math.min(x0, p.x / cx)
        y0 = Math.min(y0, p.y / cy)
        x1 = Math.max(x1, p.x / cx)
        y1 = Math.max(y1, p.y / cy)
      }
    }
    if (!(x1 >= x0)) continue
    const ox = Math.floor(x0 + 1e-9)
    const oy = Math.floor(y0 + 1e-9)
    const w = Math.max(1, Math.ceil(x1 - 1e-9) - ox)
    const h = Math.max(1, Math.ceil(y1 - 1e-9) - oy)
    const local = part.map((ring) => ring.map((p) => ({ x: p.x / cx - ox, y: p.y / cy - oy })))
    const grid = rasterize(local, [], 1, w, h)
    for (let y = 0; y < h; y++) {
      const gy = oy + y
      if (gy < 0 || gy >= gh) continue
      for (let x = 0; x < w; x++) {
        const gx = ox + x
        if (gx >= 0 && gx < gw && grid.get(x, y)) occ[gy * gw + gx] = 1
      }
    }
  }

  const minArea = Math.max(0, rules.minShare) * stockW * stockH
  const narrow = Math.max(0, rules.minWidth) * Math.min(stockW, stockH)
  // 0 at the narrowest width that counts, 1 from WIDTH_FULL times that.
  const weightOf = (w: number, h: number): number =>
    narrow <= 0 ? 1 : Math.min(1, Math.max(0, (Math.min(w, h) - narrow) / ((WIDTH_FULL - 1) * narrow)))
  const pieces: LeftoverPiece[] = []
  const heights = new Int32Array(gw)
  const stackX = new Int32Array(gw + 1)
  const stackH = new Int32Array(gw + 1)
  while (pieces.length < MAX_PIECES) {
    // The free rectangle worth most (area times weight): the histogram method,
    // which visits every maximal rectangle.
    heights.fill(0)
    let best = 0
    let bx = 0
    let by = 0
    let bw = 0
    let bh = 0
    for (let y = 0; y < gh; y++) {
      let top = 0
      for (let x = 0; x <= gw; x++) {
        const hgt = x < gw ? (heights[x] = occ[y * gw + x] ? 0 : heights[x] + 1) : 0
        let start = x
        while (top > 0 && stackH[top - 1] >= hgt) {
          top--
          const rh = stackH[top]
          const rw = x - stackX[top]
          start = stackX[top]
          const worth = rw * rh * cx * cy >= minArea - 1e-9 ? rw * rh * weightOf(rw * cx, rh * cy) : 0
          if (worth > best) {
            best = worth
            bx = start
            by = y - rh + 1
            bw = rw
            bh = rh
          }
        }
        stackX[top] = start
        stackH[top] = hgt
        top++
      }
    }
    if (best <= 0) break
    pieces.push({ sheet, x: bx * cx, y: by * cy, w: bw * cx, h: bh * cy, weight: weightOf(bw * cx, bh * cy) })
    for (let y = by; y < by + bh; y++) occ.fill(1, y * gw + bx, y * gw + bx + bw)
  }
  return pieces
}

/**
 * Measures one sheet: the pieces stockLeftover() finds for the parts placed on
 * it (their `sheet` is filled in by the caller). The nesting engines offer
 * their own (RasterEngine.sheetLeftover), which gives the same pieces faster.
 */
export type SheetMeasure = (placements: PlacedAt[], w: number, h: number, rules: LeftoverRules) => LeftoverPiece[]

/** The plain SheetMeasure: stockLeftover() on the placed parts' outlines. */
export function measureSheet(shapes: Map<number, PlacedShape>): SheetMeasure {
  return (placements, w, h, rules) => {
    const rings: Pt[][][] = []
    for (const pl of placements) {
      const shape = shapes.get(pl.partId)
      if (shape) rings.push(placedRings(shape, pl))
    }
    return stockLeftover(rings, w, h, rules)
  }
}

/**
 * What a piece adds to Leftover.score: its weighted share of the stock to the
 * power rules.exponent. The three powers the options offer are taken by square
 * roots, which every platform (and the Rust engine) rounds the same way;
 * Math.pow may differ in the last digit from one to the next.
 */
export function pieceScore(piece: LeftoverPiece, w: number, h: number, rules: LeftoverRules): number {
  const share = ((piece.w * piece.h) / (w * h)) * piece.weight
  if (rules.exponent === 1) return share
  if (rules.exponent === 1.5) return share * Math.sqrt(share)
  if (rules.exponent === 1.25) return share * Math.sqrt(Math.sqrt(share))
  return Math.pow(share, rules.exponent)
}

/**
 * The leftover of a whole nest. `stock(sheet)` gives each sheet's stock
 * rectangle.
 */
export function nestLeftover(
  shapes: Map<number, PlacedShape>,
  placements: PlacedAt[],
  sheets: number,
  stock: (sheet: number) => { w: number; h: number },
  rules: LeftoverRules = DEFAULT_LEFTOVER_RULES,
  measure: SheetMeasure = measureSheet(shapes)
): Leftover {
  const bySheet: PlacedAt[][] = Array.from({ length: sheets }, () => [])
  for (const pl of placements) if (shapes.has(pl.partId) && bySheet[pl.sheet]) bySheet[pl.sheet].push(pl)
  const out: Leftover = { pieces: [], area: 0, worth: 0, score: 0 }
  for (let si = 0; si < sheets; si++) {
    const { w, h } = stock(si)
    for (const piece of measure(bySheet[si], w, h, rules)) {
      piece.sheet = si
      out.pieces.push(piece)
      out.area += piece.w * piece.h
      out.worth += piece.w * piece.h * piece.weight
      out.score += pieceScore(piece, w, h, rules)
    }
  }
  return out
}

/**
 * Total length of cut line that parts on the same sheet share: stretches where
 * a straight edge of one lies on a straight edge of another, within `tol`.
 * Only edges of at least `minEdge` are looked at, which leaves out the short
 * chords curves are made of (they hardly ever coincide, and there are many).
 */
export function sharedCutLength(shapes: Map<number, PlacedShape>, placements: PlacedAt[], tol: number, minEdge: number): number {
  interface Seg {
    ax: number
    ay: number
    ux: number
    uy: number
    len: number
  }
  interface Item {
    sheet: number
    x0: number
    y0: number
    x1: number
    y1: number
    segs: Seg[]
  }
  const items: Item[] = []
  for (const pl of placements) {
    const shape = shapes.get(pl.partId)
    if (!shape) continue
    const item: Item = { sheet: pl.sheet, x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity, segs: [] }
    for (const ring of placedRings(shape, pl)) {
      for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const a = ring[j]
        const b = ring[i]
        item.x0 = Math.min(item.x0, a.x)
        item.y0 = Math.min(item.y0, a.y)
        item.x1 = Math.max(item.x1, a.x)
        item.y1 = Math.max(item.y1, a.y)
        const len = Math.hypot(b.x - a.x, b.y - a.y)
        if (len >= minEdge) item.segs.push({ ax: a.x, ay: a.y, ux: (b.x - a.x) / len, uy: (b.y - a.y) / len, len })
      }
    }
    if (item.segs.length > 0) items.push(item)
  }
  items.sort((p, q) => p.sheet - q.sheet || p.x0 - q.x0)
  let total = 0
  for (let i = 0; i < items.length; i++) {
    const a = items[i]
    for (let j = i + 1; j < items.length; j++) {
      const b = items[j]
      if (b.sheet !== a.sheet || b.x0 > a.x1 + tol) break
      if (b.y0 > a.y1 + tol || b.y1 < a.y0 - tol) continue
      for (const s of a.segs) {
        for (const t of b.segs) {
          // Parallel (either direction), and t's start on s's line.
          const cross = s.ux * t.uy - s.uy * t.ux
          if (Math.abs(cross) * Math.min(s.len, t.len) > tol) continue
          const dx = t.ax - s.ax
          const dy = t.ay - s.ay
          if (Math.abs(dx * s.uy - dy * s.ux) > tol) continue
          // Overlap of the two along s.
          const p0 = dx * s.ux + dy * s.uy
          const p1 = p0 + (s.ux * t.ux + s.uy * t.uy) * t.len
          const over = Math.min(s.len, Math.max(p0, p1)) - Math.max(0, Math.min(p0, p1))
          if (over > tol) total += over
        }
      }
    }
  }
  return total
}
