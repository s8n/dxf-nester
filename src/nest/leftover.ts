// What a nest leaves behind, and how much cut line its parts share: the two
// measures layouts are compared by once parts placed and material used are
// equal (see "Optimization goal" in the README). Depends on geometry only, so
// the benchmark can apply it to the result of any version of the nester.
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
}

export interface Leftover {
  pieces: LeftoverPiece[]
  /** Sum of the pieces' areas. */
  area: number
  /**
   * What layouts are ranked by: per piece its share `s` of one stock rectangle,
   * as s^1.5, summed. A small offcut is much less useful than a large one, so
   * area counts for more the bigger the piece it is on: on a piece of 30 % of
   * a sheet about 2.4 times what it counts on one of 5 %, and merging two
   * pieces of 20 % into one is worth giving up a fifth of their area.
   */
  score: number
}

/** Default for NestOptions.minOffcut: a piece under this share of the stock is scrap. */
export const DEFAULT_MIN_OFFCUT = 0.02

/** Cells along the longer side of the grid the free space is measured on. */
const GRID = 256
/** Most pieces looked for per sheet. */
const MAX_PIECES = 16

function placedRings(shape: PlacedShape, pl: PlacedAt): Pt[][] {
  const cos = Math.cos(pl.theta)
  const sin = Math.sin(pl.theta)
  return shape.rings.map((ring) =>
    ring.map((p) => {
      const x = pl.mirror ? -p.x : p.x
      return { x: x * cos - p.y * sin + pl.tx, y: x * sin + p.y * cos + pl.ty }
    })
  )
}

/**
 * The reusable leftover of one stock rectangle (a sheet, or the used part of a
 * strip): the free space, windows inside parts included, taken apart into
 * rectangles, biggest first. A rectangle counts if it is at least `minShare`
 * of the stock by area and not a sliver: its short side at least half the side
 * of a square of that area. Everything smaller is scrap and counts for
 * nothing. Measured on a coarse grid, on the safe side: a cell a part touches
 * is not free.
 */
export function stockLeftover(rings: Pt[][][], stockW: number, stockH: number, minShare: number, sheet = 0): LeftoverPiece[] {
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

  const minArea = Math.max(0, minShare) * stockW * stockH
  const minSide = Math.sqrt(minArea) / 2
  const minW = Math.max(1, Math.ceil(minSide / cx - 1e-9))
  const minH = Math.max(1, Math.ceil(minSide / cy - 1e-9))
  const pieces: LeftoverPiece[] = []
  const heights = new Int32Array(gw)
  const stackX = new Int32Array(gw + 1)
  const stackH = new Int32Array(gw + 1)
  while (pieces.length < MAX_PIECES) {
    // Largest free rectangle that is not a sliver: the histogram method, which
    // visits every maximal rectangle.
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
          if (rh >= minH && rw >= minW && rw * rh > best) {
            best = rw * rh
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
    if (best === 0 || best * cx * cy < minArea - 1e-9) break
    pieces.push({ sheet, x: bx * cx, y: by * cy, w: bw * cx, h: bh * cy })
    for (let y = by; y < by + bh; y++) occ.fill(1, y * gw + bx, y * gw + bx + bw)
  }
  return pieces
}

/**
 * The leftover of a whole nest. `stock(sheet)` gives each sheet's stock
 * rectangle; `minShare` is the share of it below which a piece is scrap.
 */
export function nestLeftover(
  shapes: Map<number, PlacedShape>,
  placements: PlacedAt[],
  sheets: number,
  stock: (sheet: number) => { w: number; h: number },
  minShare: number
): Leftover {
  const bySheet: Pt[][][][] = Array.from({ length: sheets }, () => [])
  for (const pl of placements) {
    const shape = shapes.get(pl.partId)
    if (shape && bySheet[pl.sheet]) bySheet[pl.sheet].push(placedRings(shape, pl))
  }
  const out: Leftover = { pieces: [], area: 0, score: 0 }
  for (let si = 0; si < sheets; si++) {
    const { w, h } = stock(si)
    for (const piece of stockLeftover(bySheet[si], w, h, minShare, si)) {
      const share = (piece.w * piece.h) / (w * h)
      out.pieces.push(piece)
      out.area += piece.w * piece.h
      out.score += Math.pow(share, 1.5)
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
