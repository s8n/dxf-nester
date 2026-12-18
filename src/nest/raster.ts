import type { Pt } from '../geom'

/** Row-major bitmap with 32 pixels per word, used as occupancy grid and part masks. */
export class BitGrid {
  readonly w: number
  readonly words: number
  h: number
  data: Uint32Array

  constructor(w: number, h: number) {
    this.w = Math.max(1, w)
    this.words = (this.w + 31) >> 5
    this.h = Math.max(1, h)
    this.data = new Uint32Array(this.words * this.h)
  }

  ensureRows(h: number): void {
    if (h <= this.h) return
    const nh = Math.max(h, this.h * 2, 64)
    const nd = new Uint32Array(this.words * nh)
    nd.set(this.data)
    this.data = nd
    this.h = nh
  }

  set(x: number, y: number): void {
    if (x < 0 || y < 0 || x >= this.w || y >= this.h) return
    this.data[y * this.words + (x >> 5)] |= 1 << (x & 31)
  }

  get(x: number, y: number): number {
    if (x < 0 || y < 0 || x >= this.w || y >= this.h) return 0
    return (this.data[y * this.words + (x >> 5)] >>> (x & 31)) & 1
  }

  fillSpan(y: number, x0: number, x1: number): void {
    if (y < 0 || y >= this.h) return
    x0 = Math.max(0, x0)
    x1 = Math.min(this.w - 1, x1)
    if (x0 > x1) return
    const row = y * this.words
    const w0 = x0 >> 5
    const w1 = x1 >> 5
    const first = 0xffffffff << (x0 & 31)
    const lastBits = x1 & 31
    const last = lastBits === 31 ? 0xffffffff : (1 << (lastBits + 1)) - 1
    if (w0 === w1) {
      this.data[row + w0] |= first & last
      return
    }
    this.data[row + w0] |= first
    for (let i = w0 + 1; i < w1; i++) this.data[row + i] = 0xffffffff
    this.data[row + w1] |= last
  }

  popcount(): number {
    let n = 0
    for (let i = 0; i < this.data.length; i++) {
      let v = this.data[i]
      v -= (v >>> 1) & 0x55555555
      v = (v & 0x33333333) + ((v >>> 2) & 0x33333333)
      n += (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24
    }
    return n
  }
}

/**
 * Pixel-space snapping tolerance. A coordinate this close to a pixel boundary
 * is treated as lying on it, so float noise (an edge at 224.99999999999997 px)
 * cannot push a part into one more pixel column than it really covers.
 */
export const PX_EPS = 1e-7

export function snapPx(v: number): number {
  const r = Math.round(v)
  return Math.abs(v - r) < PX_EPS ? r : v
}

/**
 * Rasterize a part into exactly the pixels it reaches into: conservative (the
 * part never extends outside its mask) and tight (a pixel the part only
 * touches along its border is left clear).
 *
 * Closed rings are filled with the even-odd rule at pixel centres (holes stay
 * empty so other parts can nest inside them), and every ring edge marks each
 * pixel whose interior it passes through. An edge running exactly along a
 * pixel boundary marks nothing itself — the fill covers its material side — so
 * a part N pixels wide gets a mask N pixels wide and parts tile without waste.
 * Open chains have no material side, so their segments mark every pixel they
 * touch, boundary included.
 *
 * Points are expected in local units with bbox min at (0,0); scale = pixels per unit.
 */
export function rasterize(rings: Pt[][], opens: Pt[][], scale: number, w: number, h: number): BitGrid {
  const grid = new BitGrid(w, h)
  // Even-odd scanline fill across all rings.
  const xs: number[] = []
  for (let y = 0; y < h; y++) {
    const sy = (y + 0.5) / scale
    xs.length = 0
    for (const ring of rings) {
      for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const a = ring[j]
        const b = ring[i]
        if (a.y > sy !== b.y > sy) {
          xs.push(a.x + ((sy - a.y) * (b.x - a.x)) / (b.y - a.y))
        }
      }
    }
    if (xs.length < 2) continue
    xs.sort((p, q) => p - q)
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const x0 = Math.ceil(xs[k] * scale - 0.5)
      const x1 = Math.floor(xs[k + 1] * scale - 0.5)
      grid.fillSpan(y, x0, x1)
    }
  }
  const stroke = (pts: Pt[], closed: boolean) => {
    const n = pts.length
    const segs = closed ? n : n - 1
    for (let i = 0; i < segs; i++) {
      const a = pts[i]
      const b = pts[(i + 1) % n]
      cover(grid, snapPx(a.x * scale), snapPx(a.y * scale), snapPx(b.x * scale), snapPx(b.y * scale), closed)
    }
  }
  for (const r of rings) stroke(r, true)
  for (const o of opens) stroke(o, false)
  return grid
}

/**
 * Mark the pixels a segment (pixel coordinates) passes through, row by row.
 * `tight`: only pixels whose open interior the segment enters; otherwise also
 * the pixel above/right of a boundary it lies on or ends at.
 */
function cover(grid: BitGrid, x0: number, y0: number, x1: number, y1: number, tight: boolean): void {
  if (y0 > y1) {
    let t = x0
    x0 = x1
    x1 = t
    t = y0
    y0 = y1
    y1 = t
  }
  const xmin = Math.min(x0, x1)
  const xmax = Math.max(x0, x1)
  const span = (j: number, xa: number, xb: number): void => {
    if (tight) grid.fillSpan(j, Math.floor(xa), Math.ceil(xb) - 1)
    else grid.fillSpan(j, Math.min(Math.floor(xa), grid.w - 1), Math.min(Math.floor(xb), grid.w - 1))
  }
  if (y0 === y1) {
    const j = Math.floor(y0)
    if (!tight) span(Math.min(j, grid.h - 1), xmin, xmax)
    else if (j !== y0) span(j, xmin, xmax)
    return
  }
  const slope = (x1 - x0) / (y1 - y0)
  const j1 = tight ? Math.ceil(y1) - 1 : Math.min(Math.floor(y1), grid.h - 1)
  for (let j = Math.floor(y0); j <= j1; j++) {
    // The stretch of the segment inside this pixel row.
    let xa = j <= y0 ? x0 : snapPx(x0 + (j - y0) * slope)
    let xb = j + 1 >= y1 ? x1 : snapPx(x0 + (j + 1 - y0) * slope)
    if (xa > xb) {
      const t = xa
      xa = xb
      xb = t
    }
    span(j, Math.max(xa, xmin), Math.min(xb, xmax))
  }
}

/** Morphological dilation by a (2g+1)² square kernel; result is padded by g on all sides. */
export function dilate(src: BitGrid, g: number): BitGrid {
  const out = new BitGrid(src.w + 2 * g, src.h + 2 * g)
  orInto(out, src, g, g)
  if (g <= 0) return out
  const words = out.words
  // Horizontal: g passes of row |= row<<1 | row>>1.
  for (let pass = 0; pass < g; pass++) {
    for (let y = 0; y < out.h; y++) {
      const base = y * words
      let carryL = 0 // for <<1, carries the top bit of the previous (lower) word
      let prevTop = 0
      // <<1 pass (left to right)
      for (let i = 0; i < words; i++) {
        const v = out.data[base + i]
        prevTop = v >>> 31
        out.data[base + i] = v | ((v << 1) | carryL)
        carryL = prevTop
      }
      // >>1 pass (right to left)
      let carryR = 0
      for (let i = words - 1; i >= 0; i--) {
        const v = out.data[base + i]
        const bottom = v & 1
        out.data[base + i] = v | ((v >>> 1) | (carryR << 31))
        carryR = bottom
      }
    }
  }
  // Vertical: g passes of row |= rowAbove | rowBelow (using the previous pass snapshot).
  let prev = out.data
  for (let pass = 0; pass < g; pass++) {
    const cur = prev.slice()
    for (let y = 0; y < out.h; y++) {
      const base = y * words
      if (y > 0) {
        const up = (y - 1) * words
        for (let i = 0; i < words; i++) cur[base + i] |= prev[up + i]
      }
      if (y + 1 < out.h) {
        const dn = (y + 1) * words
        for (let i = 0; i < words; i++) cur[base + i] |= prev[dn + i]
      }
    }
    prev = cur
  }
  out.data = prev
  return out
}

/**
 * Vertical erosion for banded fit scanning: row j is the AND of `src` rows
 * j-st+1 .. j (rows below st-1 stay empty). Every set cell of the result sits
 * on a set cell of `src` shifted down by each of 0 .. st-1 rows, so if it
 * collides at (ox, oy) then `src` collides at every (ox, oy .. oy+st-1) — and
 * collide()'s skip distances carry over to the whole band.
 */
export function bandMask(src: BitGrid, st: number): BitGrid {
  const out = new BitGrid(src.w, src.h)
  const words = src.words
  for (let y = st - 1; y < src.h; y++) {
    for (let i = 0; i < words; i++) {
      let v = 0xffffffff
      for (let k = 0; k < st; k++) v &= src.data[(y - k) * words + i]
      out.data[y * words + i] = v
    }
  }
  return out
}

/**
 * Test whether `mask` placed with its origin at (ox, oy) overlaps set bits of `occ`.
 * Requires 0 <= ox, ox + mask.w <= occ.w, and occ.h >= oy + mask.h.
 *
 * Returns 0 when the placement is free. On collision returns a skip distance
 * d >= 1 with the guarantee that placements at ox+1 .. ox+d-1 all collide too,
 * so a left-to-right scan may advance x by d without missing any free position
 * (including positions inside pockets and holes — the guarantee is exact, not
 * heuristic). The distance comes from the rightmost conflicting occupied cell c
 * of the first conflicting mask row: sliding right, that row keeps a set bit on
 * c, or on an occupied cell right after it, until its next hole below the hit
 * has passed the end of that occupied stretch.
 */
export function collide(occ: BitGrid, mask: BitGrid, ox: number, oy: number): number {
  const s = ox & 31
  const wi = ox >> 5
  const mw = mask.words
  const ow = occ.words
  const mdata = mask.data
  const odata = occ.data
  for (let my = 0; my < mask.h; my++) {
    const mbase = my * mw
    const obase = (oy + my) * ow + wi
    let carry = 0
    let confAt = -1
    let confBits = 0
    for (let i = 0; i < mw; i++) {
      const m = mdata[mbase + i]
      let bits: number
      if (s === 0) {
        bits = m
      } else {
        bits = (m << s) | carry
        carry = m >>> (32 - s)
      }
      const conf = bits & odata[obase + i]
      if (conf) {
        confAt = i
        confBits = conf
      }
    }
    if (carry) {
      const conf = carry & odata[obase + mw]
      if (conf) {
        confAt = mw
        confBits = conf
      }
    }
    if (confAt < 0) continue
    // Rightmost conflicting occupancy column (absolute) and the mask column on it.
    const c = ((wi + confAt) << 5) + 31 - Math.clz32(confBits >>> 0)
    const mcol = c - ox
    // Find the highest clear mask bit m0 below mcol in this row: every position
    // ox' in (ox, c - m0) still has a set mask bit landing on cell c.
    let m0 = -1
    if (mcol > 0) {
      let w2 = (mcol - 1) >> 5
      const top = (mcol - 1) & 31
      let inv = ~mdata[mbase + w2] & (top === 31 ? -1 : (1 << (top + 1)) - 1)
      for (;;) {
        if (inv) {
          m0 = (w2 << 5) + 31 - Math.clz32(inv >>> 0)
          break
        }
        if (--w2 < 0) break
        inv = ~mdata[mbase + w2]
      }
    }
    // The occupied cells that follow c without a break are in the way just the
    // same: the mask's cells from m0+1 on have to get past the last of them.
    const rowBase = (oy + my) * ow
    let e = c
    let w3 = (c + 1) >> 5
    if (w3 < ow) {
      let free = ~odata[rowBase + w3] & (-1 << ((c + 1) & 31))
      for (;;) {
        if (free) {
          e = (w3 << 5) + 31 - Math.clz32((free & -free) >>> 0) - 1
          break
        }
        if (++w3 >= ow) {
          e = (ow << 5) - 1
          break
        }
        free = ~odata[rowBase + w3]
      }
    }
    return e - m0 - ox
  }
  return 0
}

/**
 * Count set bits of `mask` (placed at ox, oy) that coincide with set bits of `occ`.
 * Same bounds requirements as collide().
 */
export function overlapCount(occ: BitGrid, mask: BitGrid, ox: number, oy: number): number {
  const s = ox & 31
  const wi = ox >> 5
  const mw = mask.words
  const ow = occ.words
  const mdata = mask.data
  const odata = occ.data
  let n = 0
  for (let my = 0; my < mask.h; my++) {
    const mbase = my * mw
    const obase = (oy + my) * ow + wi
    let carry = 0
    for (let i = 0; i < mw; i++) {
      const m = mdata[mbase + i]
      let v: number
      if (s === 0) {
        v = m & odata[obase + i]
      } else {
        v = ((m << s) | carry) & odata[obase + i]
        carry = m >>> (32 - s)
      }
      if (v) {
        v -= (v >>> 1) & 0x55555555
        v = (v & 0x33333333) + ((v >>> 2) & 0x33333333)
        n += (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24
      }
    }
    if (carry) {
      let v = carry & odata[obase + mw]
      if (v) {
        v -= (v >>> 1) & 0x55555555
        v = (v & 0x33333333) + ((v >>> 2) & 0x33333333)
        n += (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24
      }
    }
  }
  return n
}

/** OR `src` into `dst` at (ox, oy). Same bounds requirements as collide(). */
export function orInto(dst: BitGrid, src: BitGrid, ox: number, oy: number): void {
  const s = ox & 31
  const wi = ox >> 5
  const sw = src.words
  const dw = dst.words
  dst.ensureRows(oy + src.h)
  for (let sy = 0; sy < src.h; sy++) {
    const sbase = sy * sw
    const dbase = (oy + sy) * dw + wi
    let carry = 0
    for (let i = 0; i < sw; i++) {
      const m = src.data[sbase + i]
      if (s === 0) {
        dst.data[dbase + i] |= m
      } else {
        dst.data[dbase + i] |= (m << s) | carry
        carry = m >>> (32 - s)
      }
    }
    if (carry) dst.data[dbase + sw] |= carry
  }
}

/**
 * The longest unbroken stretch of cells in row y, columns [x0, x1), that are
 * set (`bit` 1) or clear (`bit` 0). A row past the grid's end is all clear.
 */
export function longestRun(grid: BitGrid, y: number, x0: number, x1: number, bit: 0 | 1): number {
  if (y >= grid.h) return bit ? 0 : Math.max(0, x1 - x0)
  const base = y * grid.words
  const data = grid.data
  let best = 0
  let run = 0
  for (let x = x0; x < x1; ) {
    const word = data[base + (x >> 5)]
    // A whole word of the wanted kind at once.
    if ((x & 31) === 0 && x + 32 <= x1 && word === (bit ? 0xffffffff : 0)) {
      run += 32
      x += 32
    } else {
      if (((word >>> (x & 31)) & 1) === bit) run++
      else {
        if (run > best) best = run
        run = 0
      }
      x++
    }
  }
  return run > best ? run : best
}

/**
 * The first column c >= from at which row y has `len` cells in a row that are
 * clear (`bit` 0, the default) or set, or -1 if there is no such stretch
 * before the grid's right edge. A row past the grid's end is all clear.
 */
export function nextRoom(grid: BitGrid, y: number, from: number, len: number, bit: 0 | 1 = 0): number {
  const w = grid.w
  if (from + len > w) return -1
  if (y >= grid.h) return bit ? -1 : from
  const base = y * grid.words
  const data = grid.data
  const full = bit ? 0xffffffff : 0
  let start = from
  for (let x = from; x < w; ) {
    const word = data[base + (x >> 5)]
    if ((x & 31) === 0 && word === full) x += 32
    else if (((word >>> (x & 31)) & 1) === bit) x++
    else {
      start = ++x
      if (start + len > w) return -1
      continue
    }
    if (x - start >= len) return start
  }
  return -1
}
