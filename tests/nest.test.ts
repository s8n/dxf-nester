import { describe, expect, it } from 'vitest'
import {
  MAX_BALANCE_ROUNDS,
  betterPass,
  createNestContext,
  finalizeNest,
  nest,
  planBalanced,
  planImprove,
  planStage1,
  runPassSpec,
  tidySmallParts,
} from '../src/nest/nester'
import type { NestPart, PassResult, Placement } from '../src/nest/nester'
import { nestLeftover } from '../src/nest/leftover'
import { compactPlacements } from '../src/nest/compact'
import { gridPass } from './grid-pass'
import { BitGrid, bandMask, collide, overlapCount, rasterize } from '../src/nest/raster'
import type { Pt } from '../src/geom'

function rectPart(id: number, w: number, h: number, count = 1): NestPart {
  const rings: Pt[][] = [
    [
      { x: 0, y: 0 },
      { x: w, y: 0 },
      { x: w, y: h },
      { x: 0, y: h },
    ],
  ]
  return { id, rings, opens: [], width: w, height: h, area: w * h, count }
}

/** Axis-aligned bbox of a placed rectangle part. */
function placedBBox(part: NestPart, pl: Placement): { minX: number; minY: number; maxX: number; maxY: number } {
  const cos = Math.cos(pl.theta)
  const sin = Math.sin(pl.theta)
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const ring of part.rings) {
    for (const p of ring) {
      const x0 = pl.mirror ? -p.x : p.x
      const x = x0 * cos - p.y * sin + pl.tx
      const y = x0 * sin + p.y * cos + pl.ty
      minX = Math.min(minX, x)
      minY = Math.min(minY, y)
      maxX = Math.max(maxX, x)
      maxY = Math.max(maxY, y)
    }
  }
  return { minX, minY, maxX, maxY }
}

const baseOpts = {
  gap: 2,
  margin: 0,
  resolution: 0.5,
  sheetWidth: null,
  sheetHeight: null,
  rotationStep: 90,
  mirror: false,
}

describe('rasterize', () => {
  it('gives a pixel-aligned shape exactly its own pixels', () => {
    const grid = rasterize([[{ x: 0, y: 0 }, { x: 5, y: 0 }, { x: 5, y: 2 }, { x: 0, y: 2 }]], [], 2, 10, 4)
    expect(grid.popcount()).toBe(40)
    // Float noise on an edge must not spill into another pixel column.
    const noisy = rasterize([[{ x: 0, y: 0 }, { x: 4.5 + 1e-13, y: 0 }, { x: 4.5 + 1e-13, y: 2 }, { x: 0, y: 2 }]], [], 2, 10, 4)
    expect(noisy.popcount()).toBe(36)
  })

  it('covers every point of slanted and open outlines', () => {
    const ring = [{ x: 0, y: 0.3 }, { x: 9.7, y: 0 }, { x: 7.1, y: 6.9 }, { x: 2.2, y: 4.4 }]
    const open = [{ x: 0.4, y: 6.9 }, { x: 9.7, y: 3.1 }]
    for (const scale of [1, 1.7, 3.3]) {
      const w = Math.ceil(9.7 * scale)
      const h = Math.ceil(6.9 * scale)
      const grid = rasterize([ring], [open], scale, w, h)
      const segs = [...ring.map((a, i) => [a, ring[(i + 1) % ring.length]]), [open[0], open[1]]]
      for (const [a, b] of segs) {
        for (let k = 0; k <= 400; k++) {
          const x = (a.x + ((b.x - a.x) * k) / 400) * scale
          const y = (a.y + ((b.y - a.y) * k) / 400) * scale
          // A point on a pixel boundary may belong to either neighbour.
          const hit = [x - 1e-9, x + 1e-9].some((px) => [y - 1e-9, y + 1e-9].some((py) => grid.get(Math.floor(px), Math.floor(py)) === 1))
          expect(hit, `scale ${scale}: (${x}, ${y}) not covered`).toBe(true)
        }
      }
    }
  })
})

describe('bandMask', () => {
  it('only rejects band positions where every row collides', () => {
    let seed = 7
    const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32)
    for (let trial = 0; trial < 40; trial++) {
      const mask = new BitGrid(5 + Math.floor(rnd() * 40), 3 + Math.floor(rnd() * 20))
      for (let y = 0; y < mask.h; y++) for (let x = 0; x < mask.w; x++) if (rnd() < 0.8) mask.set(x, y)
      const occ = new BitGrid(90, 60)
      for (let i = 0; i < 12; i++) occ.set(Math.floor(rnd() * 90), Math.floor(rnd() * 60))
      const st = 1 + Math.floor(rnd() * 8)
      const band = bandMask(mask, st)
      for (let oy = 0; oy + mask.h + st - 1 <= occ.h; oy++) {
        for (let ox = 0; ox + mask.w <= occ.w; ox++) {
          const d = collide(occ, band, ox, oy)
          if (d === 0) continue
          for (let k = 0; k < st; k++) {
            for (let j = 0; j < d; j++) {
              if (ox + j + mask.w <= occ.w) expect(collide(occ, mask, ox + j, oy + k)).toBeGreaterThan(0)
            }
          }
        }
      }
    }
  })
})

describe('overlapCount', () => {
  it('counts coinciding bits across word boundaries', () => {
    const occ = new BitGrid(96, 8)
    for (let x = 28; x < 40; x++) for (let y = 2; y < 6; y++) occ.set(x, y)
    const mask = new BitGrid(10, 4) // fully set 10x4 block
    for (let x = 0; x < 10; x++) for (let y = 0; y < 4; y++) mask.set(x, y)
    // Fully inside the occupied block.
    expect(overlapCount(occ, mask, 29, 2)).toBe(40)
    // Straddling the left edge of the block (and the 32-bit word boundary).
    expect(overlapCount(occ, mask, 22, 2)).toBe(4 * 4)
    // Rows partially outside the occupied band.
    expect(overlapCount(occ, mask, 30, 4)).toBe(10 * 2)
    // No overlap at all.
    expect(overlapCount(occ, mask, 50, 2)).toBe(0)
  })
})

describe('collide', () => {
  function bruteCollides(occ: BitGrid, mask: BitGrid, ox: number, oy: number): boolean {
    for (let y = 0; y < mask.h; y++) {
      for (let x = 0; x < mask.w; x++) {
        if (mask.get(x, y) && occ.get(ox + x, oy + y)) return true
      }
    }
    return false
  }

  it('returns sound skip distances, never jumping past a free position', () => {
    const occ = new BitGrid(160, 12)
    occ.fillSpan(3, 40, 55)
    occ.fillSpan(4, 90, 92)
    occ.fillSpan(5, 10, 12)
    occ.fillSpan(6, 120, 141)
    occ.set(7, 63)
    // Mask with holes: solid bottom row, then two prongs with a wide gap.
    const mask = new BitGrid(34, 5)
    mask.fillSpan(0, 0, 33)
    for (let y = 1; y < 5; y++) {
      mask.fillSpan(y, 0, 5)
      mask.fillSpan(y, 28, 33)
    }
    for (let oy = 0; oy <= 7; oy++) {
      for (let ox = 0; ox + mask.w <= occ.w; ) {
        const d = collide(occ, mask, ox, oy)
        expect(d === 0).toBe(!bruteCollides(occ, mask, ox, oy))
        if (d === 0) {
          ox++
        } else {
          // Every skipped position must also collide.
          for (let k = 1; k < d && ox + k + mask.w <= occ.w; k++) {
            expect(bruteCollides(occ, mask, ox + k, oy)).toBe(true)
          }
          ox += d
        }
      }
    }
  })
})

describe('nest', () => {
  it('places all instances without overlap and respects spacing', () => {
    const parts = [rectPart(1, 20, 10, 4), rectPart(2, 15, 15, 2)]
    const res = nest(parts, { ...baseOpts, sheetWidth: 50 })
    expect(res.failures).toHaveLength(0)
    expect(res.placements).toHaveLength(6)
    const byId = new Map(parts.map((p) => [p.id, p]))
    const boxes = res.placements.map((pl) => placedBBox(byId.get(pl.partId)!, pl))
    // Every part inside the sheet.
    for (const b of boxes) {
      expect(b.minX).toBeGreaterThanOrEqual(-0.6)
      expect(b.maxX).toBeLessThanOrEqual(50.6)
      expect(b.minY).toBeGreaterThanOrEqual(-0.6)
    }
    // Pairwise: rectangles must be separated by at least gap minus raster slack.
    const slack = 2 * 0.5 + 1e-6 // 2 pixels of resolution
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        const a = boxes[i]
        const b = boxes[j]
        const sepX = Math.max(a.minX - b.maxX, b.minX - a.maxX)
        const sepY = Math.max(a.minY - b.maxY, b.minY - a.maxY)
        expect(Math.max(sepX, sepY)).toBeGreaterThanOrEqual(2 - slack)
      }
    }
  })

  it('gap 0 allows touching but not overlapping', () => {
    const parts = [rectPart(1, 10, 10, 4)]
    const res = nest(parts, { ...baseOpts, gap: 0, sheetWidth: 21, resolution: 0.25 })
    expect(res.placements).toHaveLength(4)
    const boxes = res.placements.map((pl) => placedBBox(parts[0], pl))
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        const a = boxes[i]
        const b = boxes[j]
        const sepX = Math.max(a.minX - b.maxX, b.minX - a.maxX)
        const sepY = Math.max(a.minY - b.maxY, b.minY - a.maxY)
        // No interpenetration beyond raster slack.
        expect(Math.max(sepX, sepY)).toBeGreaterThanOrEqual(-0.5)
      }
    }
  })

  it('rotates long parts to fit a narrow sheet', () => {
    const parts = [rectPart(1, 40, 5)]
    const res = nest(parts, { ...baseOpts, sheetWidth: 12 })
    expect(res.failures).toHaveLength(0)
    expect(res.placements).toHaveLength(1)
    const b = placedBBox(parts[0], res.placements[0])
    expect(b.maxX - b.minX).toBeLessThan(12.1)
  })

  it('small part nests inside a big part hole', () => {
    // Square ring: 40x40 outer, 30x30 hole; a 20x20 square should land inside the hole.
    const ring: NestPart = {
      id: 1,
      rings: [
        [
          { x: 0, y: 0 },
          { x: 40, y: 0 },
          { x: 40, y: 40 },
          { x: 0, y: 40 },
        ],
        [
          { x: 5, y: 5 },
          { x: 35, y: 5 },
          { x: 35, y: 35 },
          { x: 5, y: 35 },
        ],
      ],
      opens: [],
      width: 40,
      height: 40,
      area: 40 * 40 - 30 * 30,
      count: 1,
    }
    const small = rectPart(2, 20, 20)
    const res = nest([ring, small], { ...baseOpts, resolution: 0.25, sheetWidth: 41 })
    expect(res.placements).toHaveLength(2)
    const smallPl = res.placements.find((p) => p.partId === 2)!
    const b = placedBBox(small, smallPl)
    // Inside the hole region of the ring placed at origin.
    const ringPl = res.placements.find((p) => p.partId === 1)!
    const rb = placedBBox(ring, ringPl)
    expect(b.minX).toBeGreaterThan(rb.minX + 4)
    expect(b.maxX).toBeLessThan(rb.maxX - 4)
    expect(b.minY).toBeGreaterThan(rb.minY + 4)
    expect(b.maxY).toBeLessThan(rb.maxY - 4)
  })

  it('nests parts inside the pocket of a C-shaped part', () => {
    // C-channel: 100x60 outer, 10-thick walls and floor -> 80x50 pocket open at the
    // top. Two bars stand inside the pocket, protruding through the opening. Area
    // order alone would place the (heavier) bars first and the channel on top.
    const channel: NestPart = {
      id: 1,
      rings: [
        [
          { x: 0, y: 0 },
          { x: 100, y: 0 },
          { x: 100, y: 60 },
          { x: 90, y: 60 },
          { x: 90, y: 10 },
          { x: 10, y: 10 },
          { x: 10, y: 60 },
          { x: 0, y: 60 },
        ],
      ],
      opens: [],
      width: 100,
      height: 60,
      area: 100 * 60 - 80 * 50,
      count: 1,
    }
    const bar = rectPart(2, 36, 80, 2)
    const res = nest([channel, bar], { ...baseOpts, resolution: 0.25, sheetWidth: 120 })
    expect(res.failures).toHaveLength(0)
    expect(res.placements).toHaveLength(3)
    // Bars stand inside the pocket -> the whole nest stays below y=100. Without
    // in-part nesting the channel has to sit above the bars (y >= 136).
    expect(res.sheets[0].usedH).toBeLessThan(100)
    const chPl = res.placements.find((p) => p.partId === 1)!
    const chBox = placedBBox(channel, chPl)
    for (const pl of res.placements.filter((p) => p.partId === 2)) {
      const b = placedBBox(bar, pl)
      // Each bar overlaps the channel's bbox substantially: it is inside the pocket.
      const ovX = Math.min(b.maxX, chBox.maxX) - Math.max(b.minX, chBox.minX)
      const ovY = Math.min(b.maxY, chBox.maxY) - Math.max(b.minY, chBox.minY)
      expect(ovX).toBeGreaterThan(30)
      expect(ovY).toBeGreaterThan(30)
    }
  })

  it('splits across multiple sheets when a workpiece size is set', () => {
    const parts = [rectPart(1, 30, 30, 5)]
    const res = nest(parts, { ...baseOpts, sheetWidth: 40, sheetHeight: 40, gap: 2 })
    expect(res.failures).toHaveLength(0)
    expect(res.placements).toHaveLength(5)
    expect(res.sheets.length).toBe(5) // only one 30x30 fits a 40x40 sheet
    for (const pl of res.placements) {
      const b = placedBBox(parts[0], pl)
      expect(b.maxX).toBeLessThanOrEqual(40.6)
      expect(b.maxY).toBeLessThanOrEqual(40.6)
    }
  })

  it('balances parts across fixed sheets when that nests tighter per sheet', () => {
    // 2x 70x70 and 4x 30x30 on 102x102 sheets, gap 0. Greedy top-up crams one 70
    // plus all four 30s onto sheet 1 (used ~100x100) and strands the second 70
    // alone on sheet 2. Splitting evenly (one 70 + two 30s per sheet) uses only
    // ~100x70 per sheet, so the balanced pass must win the used-area tiebreak
    // at equal sheet count.
    const parts = [rectPart(1, 70, 70, 2), rectPart(2, 30, 30, 4)]
    const res = nest(parts, { ...baseOpts, gap: 0, resolution: 0.25, sheetWidth: 102, sheetHeight: 102 })
    expect(res.failures).toHaveLength(0)
    expect(res.placements).toHaveLength(6)
    expect(res.sheets.length).toBe(2)
    for (const si of [0, 1]) {
      const onSheet = res.placements.filter((p) => p.sheet === si)
      expect(onSheet.filter((p) => p.partId === 1)).toHaveLength(1)
      expect(onSheet.filter((p) => p.partId === 2)).toHaveLength(2)
    }
  })

  it('staged pass API produces the same result as nest()', () => {
    // The app runs passes on a worker pool via createNestContext/planStage1/
    // planBalanced/runPassSpec; folding their results in spec order must be
    // exactly equivalent to the sequential nest() driver.
    const parts = [rectPart(1, 70, 70, 2), rectPart(2, 30, 30, 4), rectPart(3, 45, 20, 3)]
    const opts = { ...baseOpts, gap: 0, resolution: 0.25, sheetWidth: 102, sheetHeight: 102 }
    const direct = nest(parts, opts)

    const ctx = createNestContext(parts, opts)!
    expect(ctx).not.toBeNull()
    const stage1 = planStage1(ctx).map((spec) => runPassSpec(ctx, spec))
    let best = stage1[0]
    for (const pass of stage1.slice(1)) if (betterPass(pass, best)) best = pass
    for (let round = 0; round < MAX_BALANCE_ROUNDS; round++) {
      const sheets = best.sheets.length
      for (const spec of planBalanced(ctx, best)) {
        const pass = runPassSpec(ctx, spec)
        if (betterPass(pass, best)) best = pass
      }
      if (best.sheets.length >= sheets) break
    }
    expect(finalizeNest(ctx, best)).toEqual(direct)
  })

  // findFit used to test only every st-th row (st up to 8), so a slot a few
  // rows tall between tested rows was never found.
  it('finds a tight hole between coarse scan rows', () => {
    const frame: NestPart = {
      id: 1,
      rings: [
        [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 100 }, { x: 0, y: 100 }],
        [{ x: 20, y: 23 }, { x: 80, y: 23 }, { x: 80, y: 73 }, { x: 20, y: 73 }],
      ],
      opens: [],
      width: 100,
      height: 100,
      area: 100 * 100 - 60 * 50,
      count: 1,
    }
    const insert = rectPart(2, 55, 46)
    const opts = { ...baseOpts, gap: 0, resolution: 1, sheetWidth: 102, sheetHeight: 102, rotationStep: 0 }
    const res = nest([frame, insert], opts)
    expect(res.sheets).toHaveLength(1)
    const b = placedBBox(insert, res.placements.find((pl) => pl.partId === 2)!)
    expect(b.minY).toBeGreaterThanOrEqual(23)
    expect(b.maxY).toBeLessThanOrEqual(73)
  })

  // ...and rows between the last coarse row and the height limit were skipped,
  // opening an extra sheet for a part that fits in the top strip.
  it('fits a part into the top strip under the height limit', () => {
    const lShape: NestPart = {
      id: 1,
      rings: [[{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 55 }, { x: 20, y: 55 }, { x: 20, y: 98 }, { x: 0, y: 98 }]],
      opens: [],
      width: 100,
      height: 98,
      area: 100 * 55 + 20 * 43,
      count: 1,
    }
    const opts = { ...baseOpts, gap: 0, resolution: 1, sheetWidth: 102, sheetHeight: 100, rotationStep: 0 }
    const res = nest([lShape, rectPart(2, 50, 40)], opts)
    expect(res.failures).toHaveLength(0)
    expect(res.sheets).toHaveLength(1)
  })

  it('never rounds the pixel gap below the requested gap', () => {
    // At 1 unit/px a 1.4 gap used to round to 1 px; with this part width the
    // real clearance then came out at 1.01.
    const part = rectPart(1, 9.99, 10, 2)
    const res = nest([part], { ...baseOpts, gap: 1.4, resolution: 1, sheetWidth: 25, rotationStep: 0 })
    expect(res.placements).toHaveLength(2)
    const [a, b] = res.placements.map((pl) => placedBBox(part, pl))
    const sep = Math.max(b.minX - a.maxX, a.minX - b.maxX, b.minY - a.maxY, a.minY - b.maxY)
    expect(sep).toBeGreaterThanOrEqual(1.4)
  })

  it('reports parts too big for the workpiece', () => {
    const parts = [rectPart(1, 100, 100)]
    const res = nest(parts, { ...baseOpts, sheetWidth: 50, sheetHeight: 50 })
    expect(res.failures).toEqual([1])
    expect(res.placements).toHaveLength(0)
  })

  it('respects the margin', () => {
    const parts = [rectPart(1, 10, 10)]
    const res = nest(parts, { ...baseOpts, sheetWidth: 30, margin: 5 })
    const b = placedBBox(parts[0], res.placements[0])
    expect(b.minX).toBeGreaterThanOrEqual(5 - 0.6)
    expect(b.minY).toBeGreaterThanOrEqual(5 - 0.6)
  })

  it('compacts zero-gap nests so neighbours touch exactly', () => {
    // 37.3 x 21.7 never lands on the 0.5 grid, so the raster nest leaves gaps.
    const parts = [rectPart(1, 37.3, 21.7, 12)]
    const opts = { ...baseOpts, gap: 0, resolution: 0.5, sheetWidth: 160, rotationStep: 0 }
    const ctx = createNestContext(parts, opts)!
    const spec = planStage1(ctx)[0]
    const rawXs = [...new Set(gridPass(ctx, spec).map((p) => p.tx))].sort((a, b) => a - b)
    expect(rawXs[1] - rawXs[0]).toBeGreaterThan(37.3 + 0.1) // the grid gap being fixed

    const res = finalizeNest(ctx, runPassSpec(ctx, spec))
    const boxes = res.placements.map((pl) => placedBBox(parts[0], pl))
    // A 4 x 3 block: every part sits exactly on a multiple of its own size.
    for (const b of boxes) {
      expect(b.minX / 37.3).toBeCloseTo(Math.round(b.minX / 37.3), 9)
      expect(b.minY / 21.7).toBeCloseTo(Math.round(b.minY / 21.7), 9)
    }
    expect(new Set(boxes.map((b) => `${Math.round(b.minX / 37.3)},${Math.round(b.minY / 21.7)}`)).size).toBe(12)
    expect(res.sheets[0].usedW).toBeCloseTo(4 * 37.3, 9)
    expect(res.sheets[0].usedH).toBeCloseTo(3 * 21.7, 9)
    expect(res.utilization).toBeCloseTo((12 * 37.3 * 21.7) / (160 * 3 * 21.7), 9)
  })

  it('compaction keeps the margin, slides along walls and seats parts in holes', () => {
    // A frame with a 60 x 40 window, a bar, and a block with no room left on the
    // sheet floor, so it goes into the window.
    const frame: NestPart = {
      id: 1,
      rings: [
        [{ x: 0, y: 0 }, { x: 80.3, y: 0 }, { x: 80.3, y: 60.3 }, { x: 0, y: 60.3 }],
        [{ x: 10.15, y: 10.15 }, { x: 70.15, y: 10.15 }, { x: 70.15, y: 50.15 }, { x: 10.15, y: 50.15 }],
      ],
      opens: [],
      width: 80.3,
      height: 60.3,
      area: 80.3 * 60.3 - 60 * 40,
      count: 1,
    }
    const parts = [frame, rectPart(2, 30.3, 20.3, 1), rectPart(3, 40.3, 60.3, 1)]
    const res = nest(parts, { ...baseOpts, gap: 0, margin: 5, resolution: 0.5, sheetWidth: 135, rotationStep: 0 })
    const box = (id: number) => placedBBox(parts[id - 1], res.placements.find((p) => p.partId === id)!)
    expect(box(1).minX).toBeCloseTo(5, 9)
    expect(box(1).minY).toBeCloseTo(5, 9)
    // The block sits in the window's bottom-left corner, touching both walls.
    expect(box(2).minX).toBeCloseTo(5 + 10.15, 9)
    expect(box(2).minY).toBeCloseTo(5 + 10.15, 9)
    // The bar slid down the frame's outer wall to the margin and touches it.
    expect(box(3).minX).toBeCloseTo(5 + 80.3, 9)
    expect(box(3).minY).toBeCloseTo(5, 9)
  })

  it('compaction brings slanted edges into full contact', () => {
    const tri = (id: number): NestPart => ({
      id,
      rings: [[{ x: 0, y: 0 }, { x: 40.7, y: 0 }, { x: 0, y: 30.2 }]],
      opens: [],
      width: 40.7,
      height: 30.2,
      area: (40.7 * 30.2) / 2,
      count: 1,
    })
    const a = tri(1)
    const b = tri(2)
    // b is a turned half a turn, placed a little up and right of where it would complete the rectangle.
    const out = compactPlacements([a, b], [
      { partId: 1, sheet: 0, theta: 0, mirror: false, tx: 0, ty: 0 },
      { partId: 2, sheet: 0, theta: Math.PI, mirror: false, tx: 42, ty: 31 },
    ], 0)
    // b drops to the floor, then slides left until the hypotenuses coincide:
    // together the two halves form the exact 40.7 x 30.2 rectangle.
    expect(out.placements[1].tx).toBeCloseTo(40.7, 9)
    expect(out.placements[1].ty).toBeCloseTo(30.2, 9)
    expect(out.extents[0].maxX).toBeCloseTo(40.7, 9)
    expect(out.extents[0].maxY).toBeCloseTo(30.2, 9)
    expect(out.placements[0]).toMatchObject({ tx: 0, ty: 0 })
  })

  it('compacts nests with a gap to exactly that gap', () => {
    // 37.3 x 21.7 with a 1.3 gap never lands on the 0.5 grid.
    const parts = [rectPart(1, 37.3, 21.7, 12)]
    const opts = { ...baseOpts, gap: 1.3, resolution: 0.5, sheetWidth: 160, rotationStep: 0 }
    const ctx = createNestContext(parts, opts)!
    const spec = planStage1(ctx)[0]
    const rawXs = [...new Set(gridPass(ctx, spec).map((p) => p.tx))].sort((a, b) => a - b)
    expect(rawXs[1] - rawXs[0]).toBeGreaterThan(37.3 + 1.3 + 0.1) // grid slack on top of the gap

    const res = finalizeNest(ctx, runPassSpec(ctx, spec))
    const boxes = res.placements.map((pl) => placedBBox(parts[0], pl))
    // A 4 x 3 block on an exact (size + gap) pitch.
    for (const b of boxes) {
      expect(b.minX / 38.6).toBeCloseTo(Math.round(b.minX / 38.6), 6)
      expect(b.minY / 23).toBeCloseTo(Math.round(b.minY / 23), 6)
    }
    expect(new Set(boxes.map((b) => `${Math.round(b.minX / 38.6)},${Math.round(b.minY / 23)}`)).size).toBe(12)
    expect(res.sheets[0].usedW).toBeCloseTo(4 * 37.3 + 3 * 1.3, 6)
    expect(res.sheets[0].usedH).toBeCloseTo(3 * 21.7 + 2 * 1.3, 6)
  })

  it('keeps the gap around corners, measured as true distance', () => {
    // b sits up and to the right of a: it drops to the floor, then slides left
    // until it is 2 from a's right edge.
    const a = rectPart(1, 20, 10)
    const b = rectPart(2, 20, 10)
    let out = compactPlacements([a, b], [
      { partId: 1, sheet: 0, theta: 0, mirror: false, tx: 0, ty: 0 },
      { partId: 2, sheet: 0, theta: 0, mirror: false, tx: 30, ty: 15 },
    ], 0, 2)
    expect(out.placements[1].tx).toBeCloseTo(22, 6)
    expect(out.placements[1].ty).toBeCloseTo(0, 6)
    // A block on a ledge (c) keeps b from dropping: b comes down onto c's
    // corner and stops when that corner is 2 away diagonally, not 2 in x or y.
    const c = rectPart(3, 10, 10)
    out = compactPlacements([c, b], [
      { partId: 3, sheet: 0, theta: 0, mirror: false, tx: 0, ty: 0 },
      { partId: 2, sheet: 0, theta: 0, mirror: false, tx: 11.2, ty: 30 },
    ], 0, 2)
    // Down: b's lower-left corner is 1.2 right of c's upper-right corner, so it stops sqrt(4 - 1.44) = 1.6 above it.
    // Left: then it cannot move left at all (it would cut the corner), and stays.
    expect(out.placements[1].tx).toBeCloseTo(11.2, 6)
    expect(out.placements[1].ty).toBeCloseTo(11.6, 6)
  })

  it('tiles parts that exactly fill the sheet', () => {
    const tile = (w: number, h: number, count: number, gap: number, sheetW = 1200, sheetH = 600) =>
      nest([rectPart(1, w, h, count)], { ...baseOpts, gap, resolution: null, sheetWidth: sheetW, sheetHeight: sheetH, rotationStep: 0 })
    // Four 300-wide parts across 1200, six rows of 100 in 600: one full sheet.
    let res = tile(300, 100, 24, 0)
    expect(res.sheets).toHaveLength(1)
    expect(res.placements).toHaveLength(24)
    expect(res.utilization).toBeCloseTo(1, 9)
    // With a 5 gap, 4 x 295 + 3 x 5 = 1200 still fits four across.
    res = tile(295, 100, 8, 5)
    expect(res.placements.filter((pl) => pl.ty === 0)).toHaveLength(4)
    // A part the size of the sheet fits it, also when the sheet is not a whole number of pixels high.
    for (const sheetH of [600, 650.3]) {
      res = tile(1200, sheetH, 1, 0, 1200, sheetH)
      expect(res.failures).toHaveLength(0)
      expect(res.placements[0]).toMatchObject({ tx: 0, ty: 0 })
    }
    // ...but not one that is larger by a hair.
    expect(tile(1200.01, 100, 1, 0).failures).toHaveLength(1)
    expect(tile(100, 600.01, 1, 0).failures).toHaveLength(1)
  })

  it('caps a resolution too fine for the sheet', () => {
    const parts = [rectPart(1, 300, 100, 3)]
    const ctx = createNestContext(parts, { ...baseOpts, gap: 0, resolution: 0.001, sheetWidth: 1200, sheetHeight: 2400 })!
    expect(ctx.res).toBeCloseTo(2400 / 8000, 12)
    const res = nest(parts, { ...baseOpts, gap: 0, resolution: 0.001, sheetWidth: 1200, sheetHeight: 2400 })
    expect(res.placements).toHaveLength(3)
    expect(res.resolution).toBeCloseTo(0.3, 12)
    // A sensible request is left alone.
    expect(createNestContext(parts, { ...baseOpts, resolution: 0.5, sheetWidth: 1200, sheetHeight: 600 })!.res).toBe(0.5)
  })

  it('survives a part with a NaN coordinate', () => {
    const bad: NestPart = { id: 2, rings: [[{ x: 0, y: 0 }, { x: NaN, y: 0 }, { x: 10, y: 10 }]], opens: [], width: 10, height: 10, area: 50, count: 1 }
    const res = nest([rectPart(1, 20, 10, 2), bad], { ...baseOpts, sheetWidth: 100 })
    expect(res.placements.filter((p) => p.partId === 1)).toHaveLength(2)
  })

  it('scans each distinct orientation of a symmetric part only once', () => {
    const lShape: NestPart = {
      id: 2,
      rings: [[{ x: 0, y: 0 }, { x: 30, y: 0 }, { x: 30, y: 8 }, { x: 8, y: 8 }, { x: 8, y: 22 }, { x: 0, y: 22 }]],
      opens: [],
      width: 30,
      height: 22,
      area: 30 * 8 + 14 * 8,
      count: 3,
    }
    const parts = [rectPart(1, 40, 20, 4), lShape]
    const opts = { ...baseOpts, gap: 1, resolution: 0.5, sheetWidth: 200, rotationStep: 90, mirror: true }
    const ctx = createNestContext(parts, opts)!
    const pass = runPassSpec(ctx, planStage1(ctx)[0])
    // A rectangle looks the same at 0/180 and 90/270, mirrored or not: 2 of 8.
    expect(ctx.partMasks.get(1)).toHaveLength(2)
    // The L has no symmetry: all 8 orientations are different.
    expect(ctx.partMasks.get(2)).toHaveLength(8)
    // Every rectangle is still placed, in the first orientation of its kind.
    const rects = pass.placements.filter((p) => p.partId === 1)
    expect(rects).toHaveLength(4)
    for (const p of rects) {
      expect(p.mirror).toBe(false)
      expect([0, Math.PI / 2]).toContain(p.theta)
    }
  })

  it('does not lose a row or column to grid rounding', () => {
    // None of these part sizes is a whole number of grid cells, so on the grid
    // alone every part carries a fraction of a cell of slack, and across a
    // sheet that adds up to a part. Each case fills its sheet exactly.
    const cases: [w: number, h: number, gap: number, sheetW: number, sheetH: number, res: number | null, perSheet: number][] = [
      [295, 95, 5, 1200, 600, null, 24], // 4 x 6, with 5 to spare in height
      [37.3, 21.7, 0, 1200, 600, null, 864], // 32 x 27
      [37.3, 21.7, 1.3, 1200, 600, null, 806], // 31 x 26
      [59.5, 59.5, 0.5, 600, 600, null, 100], // 10 x 10, 0.5 to spare
      [300, 130, 0, 1200, 650, 0.7, 20], // 4 x 5, nothing to spare, sheet not whole cells
    ]
    for (const [w, h, gap, sheetWidth, sheetHeight, resolution, perSheet] of cases) {
      const parts = [rectPart(1, w, h, perSheet + 3)]
      const res = nest(parts, { ...baseOpts, gap, resolution, sheetWidth, sheetHeight, rotationStep: 0 })
      const label = `${w} x ${h}, gap ${gap}`
      expect(res.failures, label).toHaveLength(0)
      expect(res.sheets.map((s) => s.placed), label).toEqual([perSheet, 3])
      // ...and every part is really on its sheet, the gap apart from its neighbours.
      const boxes = res.placements.filter((pl) => pl.sheet === 0).map((pl) => placedBBox(parts[0], pl))
      for (const b of boxes) {
        expect(b.maxX, label).toBeLessThanOrEqual(sheetWidth + 1e-6)
        expect(b.maxY, label).toBeLessThanOrEqual(sheetHeight + 1e-6)
        expect(b.minX / (w + gap), label).toBeCloseTo(Math.round(b.minX / (w + gap)), 6)
        expect(b.minY / (h + gap), label).toBeCloseTo(Math.round(b.minY / (h + gap)), 6)
      }
    }
  })

  it('squares up a part that was drawn askew', () => {
    // A 300 x 100 bar drawn at 30 degrees. Its bounding box as drawn is about
    // 310 x 237, and no quarter turn of that fits a 320 x 120 sheet; turned
    // back by 30 degrees it does.
    const c = Math.cos(Math.PI / 6)
    const s = Math.sin(Math.PI / 6)
    const ring = [[0, 0], [300, 0], [300, 100], [0, 100]].map(([x, y]) => ({ x: x * c - y * s + 50, y: x * s + y * c }))
    const bar: NestPart = { id: 1, rings: [ring], opens: [], width: 300 * c + 100 * s, height: 300 * s + 100 * c, area: 30000, count: 1 }
    const opts = { ...baseOpts, gap: 0, resolution: null, sheetWidth: 320, sheetHeight: 120 }

    const res = nest([bar], opts)
    expect(res.failures).toHaveLength(0)
    const box = placedBBox(bar, res.placements[0])
    expect(box.maxX - box.minX).toBeCloseTo(300, 6)
    expect(box.maxY - box.minY).toBeCloseTo(100, 6)

    // Not when the rotation steps are to be taken literally, nor when the
    // drawn direction matters (no rotation, or half turns only).
    expect(nest([bar], { ...opts, exactRotations: true }).failures).toEqual([1])
    expect(nest([bar], { ...opts, rotationStep: 0 }).failures).toEqual([1])
    expect(nest([bar], { ...opts, rotationStep: 180 }).failures).toEqual([1])

    // A part that is already square to the axes gets no extra orientations.
    const ctx = createNestContext([rectPart(2, 300, 100)], opts)!
    expect(ctx.partRotations.get(2)).toBe(ctx.rotations)
  })

  it('plans improvement passes that are reproducible, valid orders', () => {
    const parts = [rectPart(1, 70, 70, 2), rectPart(2, 30, 30, 4), rectPart(3, 45, 20, 3)]
    const ctx = createNestContext(parts, { ...baseOpts, gap: 0, resolution: 0.25, sheetWidth: 102, sheetHeight: 102 })!
    const best = runPassSpec(ctx, planStage1(ctx)[0])
    expect(best.sheets.length).toBeGreaterThan(1)

    const specs = planImprove(ctx, best, 0, 24)
    const all = ctx.instances.map((_, i) => i)
    for (const spec of specs) {
      // Every instance exactly once.
      expect([...spec.order].sort((a, b) => a - b)).toEqual(all)
      // Dealt across the sheets the best result needs, when dealt at all.
      if (spec.assign) {
        expect(spec.assign).toHaveLength(all.length)
        expect(Math.max(...spec.assign)).toBeLessThan(best.sheets.length)
      }
    }
    // Not all the same order, and both kinds of pass are there.
    expect(new Set(specs.map((s) => s.order.join())).size).toBeGreaterThan(12)
    expect(specs.some((s) => s.settle)).toBe(true)
    expect(specs.some((s) => s.assign)).toBe(true)
    expect(specs.some((s) => !s.assign)).toBe(true)
    // Spec k is the same however the range is cut up.
    expect(planImprove(ctx, best, 10, 5)).toEqual(specs.slice(10, 15))
  })

  it('never gets worse with improvement passes', () => {
    const tri = (id: number, w: number, h: number, count: number): NestPart => ({
      id,
      rings: [[{ x: 0, y: 0 }, { x: w, y: 0 }, { x: 0, y: h }]],
      opens: [],
      width: w,
      height: h,
      area: (w * h) / 2,
      count,
    })
    const parts = [tri(1, 60, 40, 4), tri(2, 35, 50, 4), rectPart(3, 45, 25, 3), rectPart(4, 20, 20, 5)]
    const opts = { ...baseOpts, gap: 0, resolution: 1, sheetWidth: 120, sheetHeight: null }
    const plain = nest(parts, opts)
    const improved = nest(parts, opts, undefined, {}, 12)
    expect(improved.placements).toHaveLength(plain.placements.length)
    expect(improved.sheets[0].usedH).toBeLessThanOrEqual(plain.sheets[0].usedH + 1e-9)
    // Reproducible: the same passes give the same nest.
    expect(nest(parts, opts, undefined, {}, 12)).toEqual(improved)
  })

  it('puts small parts into a frame\'s window rather than beside the frame', () => {
    // The lowest free spot for a 30x30 is on the sheet floor right of the
    // frame; the window is higher up but inside what the sheet already uses.
    const rings = [
      [{ x: 0, y: 0 }, { x: 200, y: 0 }, { x: 200, y: 120 }, { x: 0, y: 120 }],
      [{ x: 20, y: 20 }, { x: 20, y: 100 }, { x: 180, y: 100 }, { x: 180, y: 20 }],
    ]
    const frame: NestPart = { id: 1, rings, opens: [], width: 200, height: 120, area: 200 * 120 - 160 * 80, count: 1 }
    const opts = { ...baseOpts, gap: 2, resolution: 0.5, sheetWidth: 300, sheetHeight: 150, rotationStep: 0 }
    const res = nest([frame, rectPart(2, 30, 30, 4)], opts)
    expect(res.failures).toHaveLength(0)
    expect(res.sheets).toHaveLength(1)
    expect(res.sheets[0].usedW).toBeLessThanOrEqual(200.5)
    expect(res.sheets[0].usedH).toBeLessThanOrEqual(120.5)
    // What is left is the strip right of the frame, in one piece.
    const strip = res.leftover.pieces.reduce((p, q) => (q.w * q.h > p.w * p.h ? q : p))
    expect(strip.w).toBeGreaterThanOrEqual(97)
    expect(strip.h).toBeGreaterThanOrEqual(149)
  })
  it('moves a small part out of an offcut into space that is scrap anyway', () => {
    // A frame whose window is too small to keep, and a washer in the middle of
    // the free strip beside the frame, splitting it.
    const rings = [
      [{ x: 0, y: 0 }, { x: 200, y: 0 }, { x: 200, y: 120 }, { x: 0, y: 120 }],
      [{ x: 20, y: 20 }, { x: 20, y: 45 }, { x: 50, y: 45 }, { x: 50, y: 20 }],
    ]
    const frame: NestPart = { id: 1, rings, opens: [], width: 200, height: 120, area: 200 * 120 - 30 * 25, count: 1 }
    const washer = rectPart(2, 12, 12)
    const opts = { ...baseOpts, gap: 2, resolution: 0.5, sheetWidth: 300, sheetHeight: 150, rotationStep: 0 }
    const ctx = createNestContext([frame, washer], opts)!
    const placements: Placement[] = [
      { partId: 1, sheet: 0, theta: 0, mirror: false, tx: 0, ty: 0 },
      { partId: 2, sheet: 0, theta: 0, mirror: false, tx: 244, ty: 60 },
    ]
    const shapes = new Map<number, NestPart>([[1, frame], [2, washer]])
    const scoreOf = (pls: Placement[]): number => nestLeftover(shapes, pls, 1, () => ({ w: 300, h: 150 })).score
    const pass: PassResult = {
      placements,
      sheets: [{ usedW: 256, usedH: 120, placed: 2 }],
      placedArea: frame.area + washer.area,
      stockArea: 300 * 150,
      usedArea: 256 * 120,
      leftoverScore: scoreOf(placements),
      sharedCut: 0,
      sharedFirst: false,
      failures: [],
      spanArea: 0,
      settle: false,
      fill: false,
      stack: false,
    }
    const tidied = tidySmallParts(ctx, pass)
    expect(tidied.leftoverScore).toBeGreaterThan(pass.leftoverScore + 0.01)
    const moved = placedBBox(washer, tidied.placements[1])
    // In the window, the spacing away from its edges.
    expect(moved.minX).toBeGreaterThanOrEqual(22 - 1e-6)
    expect(moved.maxX).toBeLessThanOrEqual(48 + 1e-6)
    expect(moved.minY).toBeGreaterThanOrEqual(22 - 1e-6)
    expect(moved.maxY).toBeLessThanOrEqual(43 + 1e-6)
    expect(tidied.placements[0]).toEqual(placements[0])
    // A layout with nothing to gain comes back as it is.
    expect(tidySmallParts(ctx, tidied)).toBe(tidied)
  })
})
