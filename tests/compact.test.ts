import { describe, expect, it } from 'vitest'
import caseDxf from './fixtures/case.dxf?raw'
import { parseDxf } from '../src/dxf/parse'
import { buildParts, resetPartIds } from '../src/parts'
import { compactPlacements, createNestContext, gridPass, nest, planStage1, runPassSpec } from '../src/nest/core'
import type { NestPart, Placement } from '../src/nest/core'
import { polygonArea } from '../src/geom'
import type { Pt } from '../src/geom'

// Randomized audit of the zero-gap compaction: on nests of mixed shapes
// (solids, slanted and round outlines, frames with windows, open profiles,
// lone lines) it must bring parts into contact without ever pushing one into
// another, past the margin, or up/right.

let seed = 1
const random = (): number => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296

function part(id: number, rings: Pt[][], opens: Pt[][], count: number): NestPart {
  const all = [...rings, ...opens].flat()
  const minX = Math.min(...all.map((p) => p.x))
  const minY = Math.min(...all.map((p) => p.y))
  for (const p of all) {
    p.x -= minX
    p.y -= minY
  }
  const area = rings.reduce((sum, ring, i) => sum + (i === 0 ? 1 : -1) * Math.abs(polygonArea(ring)), 0)
  return {
    id,
    rings,
    opens,
    width: Math.max(...all.map((p) => p.x)),
    height: Math.max(...all.map((p) => p.y)),
    area: Math.max(area, 1e-3),
    count,
  }
}

const rect = (w: number, h: number, offset = 0): Pt[] => [
  { x: offset, y: offset },
  { x: w + offset, y: offset },
  { x: w + offset, y: h + offset },
  { x: offset, y: h + offset },
]

function randomParts(): NestPart[] {
  const parts: NestPart[] = []
  const n = 3 + Math.floor(random() * 5)
  for (let i = 0; i < n; i++) {
    const kind = Math.floor(random() * 7)
    const stretch = random() < 0.5 ? 1 : 1 + random() * 0.3 // half the parts miss the pixel grid
    const w = (10 + Math.floor(random() * 80)) * stretch
    const h = (10 + Math.floor(random() * 60)) * stretch
    const count = 1 + Math.floor(random() * 6)
    if (kind === 0) parts.push(part(i, [rect(w, h)], [], count))
    else if (kind === 1) parts.push(part(i, [[{ x: 0, y: 0 }, { x: w, y: 0 }, { x: w * random(), y: h }]], [], count))
    else if (kind === 2) {
      const lShape = [{ x: 0, y: 0 }, { x: w, y: 0 }, { x: w, y: h / 3 }, { x: w / 3, y: h / 3 }, { x: w / 3, y: h }, { x: 0, y: h }]
      parts.push(part(i, [lShape], [], count))
    } else if (kind === 3) {
      const round = Array.from({ length: 48 }, (_, k) => ({
        x: (w / 2) * Math.cos((k / 48) * 2 * Math.PI),
        y: (w / 2) * Math.sin((k / 48) * 2 * Math.PI),
      }))
      parts.push(part(i, [round], [], count))
    } else if (kind === 4) parts.push(part(i, [rect(w + 20, h + 20), rect(w, h, 10)], [], count))
    else if (kind === 5) parts.push(part(i, [], [[{ x: 0, y: 0 }, { x: 0, y: h }]], count))
    else parts.push(part(i, [], [[{ x: 0, y: h }, { x: 0, y: 0 }, { x: w, y: 0 }, { x: w, y: h }]], count))
  }
  return parts
}

type Segment = [Pt, Pt]
interface Placed {
  rings: Pt[][]
  pts: Pt[]
  segments: Segment[]
}

function placed(part: NestPart, placement: Placement): Placed {
  const cos = Math.cos(placement.theta)
  const sin = Math.sin(placement.theta)
  const transform = (point: Pt): Pt => {
    const x = placement.mirror ? -point.x : point.x
    return { x: x * cos - point.y * sin + placement.tx, y: x * sin + point.y * cos + placement.ty }
  }
  const rings = part.rings.map((ring) => ring.map(transform))
  const opens = part.opens.map((open) => open.map(transform))
  const segments: Segment[] = []
  for (const ring of rings) ring.forEach((point, i) => segments.push([point, ring[(i + 1) % ring.length]]))
  for (const open of opens) for (let i = 0; i + 1 < open.length; i++) segments.push([open[i], open[i + 1]])
  return { rings, pts: [...rings, ...opens].flat(), segments }
}

const TOL = 1e-6

/** Bounding boxes clearly separated: the pair can neither overlap nor touch. */
function apart(a: Placed, b: Placed): boolean {
  const box = (shape: Placed) => {
    const xs = shape.pts.map((p) => p.x)
    const ys = shape.pts.map((p) => p.y)
    return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]
  }
  const boxA = box(a)
  const boxB = box(b)
  return boxA[0] > boxB[2] + TOL || boxB[0] > boxA[2] + TOL || boxA[1] > boxB[3] + TOL || boxB[1] > boxA[3] + TOL
}

function crosses([a, b]: Segment, [c, d]: Segment): boolean {
  const side = (p: Pt, q: Pt, r: Pt) => ((q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x)) / (Math.hypot(q.x - p.x, q.y - p.y) || 1)
  const opposite = (u: number, v: number) => (u > TOL && v < -TOL) || (u < -TOL && v > TOL)
  return opposite(side(a, b, c), side(a, b, d)) && opposite(side(c, d, a), side(c, d, b))
}

function distance(p: Pt, segments: Segment[]): number {
  let best = Infinity
  for (const [a, b] of segments) {
    const dx = b.x - a.x
    const dy = b.y - a.y
    const len2 = dx * dx + dy * dy
    const t = len2 ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2)) : 0
    best = Math.min(best, Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy))
  }
  return best
}

function inMaterial(p: Pt, rings: Pt[][]): boolean {
  let inside = false
  for (const ring of rings) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      if (ring[i].y > p.y !== ring[j].y > p.y && p.x < ((ring[j].x - ring[i].x) * (p.y - ring[i].y)) / (ring[j].y - ring[i].y) + ring[i].x) inside = !inside
    }
  }
  return inside
}

/** Pairs of parts that overlap (outlines cross, or a vertex sits inside the other's material) and pairs that touch. */
function audit(parts: NestPart[], placements: Placement[]): { overlaps: number; touching: number } {
  const byId = new Map(parts.map((p) => [p.id, p]))
  const shapes = placements.map((placement) => placed(byId.get(placement.partId)!, placement))
  let overlaps = 0
  let touching = 0
  for (let i = 0; i < shapes.length; i++) {
    for (let j = i + 1; j < shapes.length; j++) {
      if (placements[i].sheet !== placements[j].sheet) continue
      const a = shapes[i]
      const b = shapes[j]
      if (apart(a, b)) continue
      let overlap = a.segments.some((edge) => b.segments.some((other) => crosses(edge, other)))
      let touch = false
      for (const [from, to] of [[a, b], [b, a]]) {
        for (const p of from.pts) {
          const separation = distance(p, to.segments)
          if (separation < TOL) touch = true
          else if (inMaterial(p, to.rings)) overlap = true
        }
      }
      if (overlap) overlaps++
      if (touch) touching++
    }
  }
  return { overlaps, touching }
}

/** Smallest distance between any two parts on the same sheet, and how many pairs sit within `near` of `gap`. */
function clearance(parts: NestPart[], placements: Placement[], gap: number, near: number): { min: number; atGap: number } {
  const byId = new Map(parts.map((p) => [p.id, p]))
  const shapes = placements.map((placement) => placed(byId.get(placement.partId)!, placement))
  const boxes = shapes.map((shape) => {
    const xs = shape.pts.map((p) => p.x)
    const ys = shape.pts.map((p) => p.y)
    return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]
  })
  let min = Infinity
  let atGap = 0
  for (let i = 0; i < shapes.length; i++) {
    for (let j = i + 1; j < shapes.length; j++) {
      if (placements[i].sheet !== placements[j].sheet) continue
      const boxA = boxes[i]
      const boxB = boxes[j]
      const reach = gap + 1
      if (boxA[0] > boxB[2] + reach || boxB[0] > boxA[2] + reach || boxA[1] > boxB[3] + reach || boxB[1] > boxA[3] + reach) continue
      // Outlines that do not cross are closest at a vertex of one of them.
      let closest = Infinity
      for (const pt of shapes[i].pts) closest = Math.min(closest, distance(pt, shapes[j].segments))
      for (const pt of shapes[j].pts) closest = Math.min(closest, distance(pt, shapes[i].segments))
      min = Math.min(min, closest)
      if (Math.abs(closest - gap) < near) atGap++
    }
  }
  return { min, atGap }
}

describe('compaction', () => {
  it('brings random nests into contact without creating overlaps', () => {
    let touchingBefore = 0
    let touchingAfter = 0
    for (let trial = 0; trial < 40; trial++) {
      seed = trial * 7919 + 13
      const parts = randomParts()
      const opts = {
        gap: 0,
        margin: trial % 2 ? 5 : 0,
        resolution: trial % 2 ? 0.5 : 0.37,
        sheetWidth: trial % 3 ? 400 : 650,
        sheetHeight: trial % 3 === 2 ? 300 : null,
        rotationStep: [0, 90, 45, 30][trial % 4],
        mirror: trial % 5 === 0,
      }
      const ctx = createNestContext(parts, opts)!
      const spec = planStage1(ctx)[0]
      const raw = gridPass(ctx, spec) // on the grid
      const pass = runPassSpec(ctx, spec) // the same, compacted at the end
      const settled = runPassSpec(ctx, { ...spec, settle: true }) // positioned exactly as it goes

      const before = audit(parts, raw)
      const after = audit(parts, pass.placements)
      // The grid nest is conservative, so nothing overlaps at any stage.
      expect(before.overlaps, `trial ${trial}: raster nest overlaps`).toBe(0)
      expect(after.overlaps, `trial ${trial}: compacted nest overlaps`).toBe(0)
      expect(audit(parts, settled.placements).overlaps, `trial ${trial}: settled nest overlaps`).toBe(0)
      touchingBefore += before.touching
      touchingAfter += after.touching

      let drift = -Infinity
      pass.placements.forEach((placement, i) => {
        drift = Math.max(drift, placement.tx - raw[i].tx, placement.ty - raw[i].ty)
      })
      expect(drift, `trial ${trial}: moved up or right`).toBeLessThanOrEqual(0)

      // Everything stays on the sheet, inside the margin.
      const byId = new Map(parts.map((p) => [p.id, p]))
      for (const [name, placements] of [['compacted', pass.placements], ['settled', settled.placements]] as const) {
        let low = Infinity
        let right = -Infinity
        let top = -Infinity
        for (const placement of placements) {
          for (const p of placed(byId.get(placement.partId)!, placement).pts) {
            low = Math.min(low, p.x, p.y)
            right = Math.max(right, p.x)
            top = Math.max(top, p.y)
          }
        }
        expect(low, `trial ${trial} ${name}: crossed the near margin`).toBeGreaterThanOrEqual(opts.margin - TOL)
        expect(right, `trial ${trial} ${name}: past the far edge`).toBeLessThanOrEqual(opts.sheetWidth - opts.margin + TOL)
        if (opts.sheetHeight != null) {
          expect(top, `trial ${trial} ${name}: past the top edge`).toBeLessThanOrEqual(opts.sheetHeight - opts.margin + TOL)
        }
      }
    }
    // On the grid only parts that happen to be pixel-aligned touch; after
    // compaction nearly every part touches something.
    expect(touchingAfter).toBeGreaterThan(3 * touchingBefore)
  }, 120_000)

  it('brings random nests with a gap to exactly that gap, never closer', () => {
    let atGapBefore = 0
    let atGapAfter = 0
    let pairs = 0
    for (let trial = 0; trial < 30; trial++) {
      seed = trial * 104729 + 7
      const parts = randomParts()
      const gap = [1.3, 4, 0.45][trial % 3]
      const opts = {
        gap,
        margin: trial % 2 ? 5 : 0,
        resolution: trial % 2 ? 0.5 : 0.37,
        sheetWidth: trial % 3 ? 400 : 650,
        sheetHeight: trial % 3 === 2 ? 300 : null,
        rotationStep: [0, 90, 45, 30][trial % 4],
        mirror: trial % 5 === 0,
      }
      const ctx = createNestContext(parts, opts)!
      const spec = planStage1(ctx)[0]
      const raw = gridPass(ctx, spec)
      const pass = runPassSpec(ctx, spec)
      const settled = runPassSpec(ctx, { ...spec, settle: true })
      const before = clearance(parts, raw, gap, 1e-6)
      const after = clearance(parts, pass.placements, gap, 1e-6)
      expect(before.min, `trial ${trial}: raster nest closer than the gap`).toBeGreaterThanOrEqual(gap - 1e-6)
      expect(after.min, `trial ${trial}: compacted nest closer than the gap`).toBeGreaterThanOrEqual(gap - 1e-6)
      expect(clearance(parts, settled.placements, gap, 1e-6).min, `trial ${trial}: settled nest closer than the gap`).toBeGreaterThanOrEqual(gap - 1e-6)
      expect(audit(parts, pass.placements).overlaps, `trial ${trial}`).toBe(0)
      expect(audit(parts, settled.placements).overlaps, `trial ${trial}`).toBe(0)
      atGapBefore += before.atGap
      atGapAfter += after.atGap
      pairs += pass.placements.length

      let drift = -Infinity
      pass.placements.forEach((placement, i) => {
        drift = Math.max(drift, placement.tx - raw[i].tx, placement.ty - raw[i].ty)
      })
      expect(drift, `trial ${trial}: moved up or right`).toBeLessThanOrEqual(0)
    }
    // On the grid hardly any pair sits at exactly the gap; afterwards most parts have a neighbour that does.
    expect(atGapAfter).toBeGreaterThan(10 * Math.max(atGapBefore, 1))
    expect(atGapAfter).toBeGreaterThan(pairs)
  }, 120_000)

  it('lets a frame slide off a part resting against its inner wall', () => {
    // The block touches the frame's inner left wall. Moving the frame left
    // takes that wall away from the block, so the block must not hold it back.
    const frame = part(1, [rect(100, 100), rect(80, 80, 10)], [], 1)
    const block = part(2, [rect(20, 20)], [], 1)
    const out = compactPlacements([frame, block], [
      { partId: 1, sheet: 0, theta: 0, mirror: false, tx: 3, ty: 0 },
      { partId: 2, sheet: 0, theta: 0, mirror: false, tx: 13, ty: 40 },
    ], 0)
    expect(out.placements[0]).toMatchObject({ tx: 0, ty: 0 })
    expect(out.placements[1]).toMatchObject({ tx: 10, ty: 10 })
  })

  // Real-world regression: a case cut from a 1200 x 600 sheet with a 10 mm
  // margin. Two pairs of 512 x 270 half-frames each enclose two 184 x 512
  // panels, side by side. The right-hand group used to end up 0.64 mm off: the
  // panel in it rested against the upper frame's inner wall, which pinned that
  // frame (and with it both panels) short of its neighbours.
  it('keeps a part out of an outline that touches another outline of the same part', () => {
    // Two squares drawn edge to edge that move as one part (as with "by
    // layer" grouping). The left one starts at a corner lying on the right
    // one's edge; it is solid all the same, not a hole of its neighbour.
    const twin: NestPart = {
      id: 1,
      rings: [
        [{ x: 10, y: 0 }, { x: 20, y: 0 }, { x: 20, y: 10 }, { x: 10, y: 10 }],
        [{ x: 10, y: 5 }, { x: 10, y: 10 }, { x: 0, y: 10 }, { x: 0, y: 0 }, { x: 10, y: 0 }],
      ],
      opens: [],
      width: 20,
      height: 10,
      area: 200,
      count: 1,
    }
    const block: NestPart = { id: 2, rings: [rect(4, 4)], opens: [], width: 4, height: 4, area: 16, count: 1 }
    const out = compactPlacements([twin, block], [
      { partId: 1, sheet: 0, theta: 0, mirror: false, tx: 0, ty: 0 },
      { partId: 2, sheet: 0, theta: 0, mirror: false, tx: 3, ty: 14 },
    ], 0, 0)
    // The block comes to rest on top of the left square.
    expect(out.placements[1].ty).toBeCloseTo(10, 9)
    expect(out.placements[1].tx).toBeCloseTo(0, 9)
  })

  // Which way a half-frame opens when it is placed decides whether the panels
  // can go inside it. That must not depend on how the parts happen to be drawn.
  it('nests the case fixture on one sheet however its parts are turned on the drawing', () => {
    const { entities } = parseDxf(caseDxf)
    resetPartIds()
    const parts = buildParts('case', entities, { mode: 'auto', joinTol: 0.01, curveTol: 0.05 })
    const turned = (degreesOf: (id: number) => number): NestPart[] =>
      parts.map((p) => {
        const angle = (degreesOf(p.id) * Math.PI) / 180
        const turn = (ring: { x: number; y: number }[]) => ring.map((q) => ({ x: q.x * Math.cos(angle) - q.y * Math.sin(angle), y: q.x * Math.sin(angle) + q.y * Math.cos(angle) }))
        const rings = p.rings.map(turn)
        const xs = rings.flat().map((q) => q.x)
        const ys = rings.flat().map((q) => q.y)
        return { id: p.id, rings, opens: p.opens.map(turn), width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys), area: p.area, count: p.count }
      })
    const opts = { gap: 0, margin: 10, resolution: null, sheetWidth: 1200, sheetHeight: 600, rotationStep: 90, mirror: false }
    for (const [name, degreesOf] of [
      ['as drawn', () => 0],
      ['a quarter turn', () => 90],
      ['a half turn', () => 180],
      ['30 degrees', () => 30],
      ['the frames a quarter turn', (id: number) => (id >= 5 ? 90 : 0)],
      ['each by its own angle', (id: number) => 20 + id * 7.3],
    ] as const) {
      const result = nest(turned(degreesOf), opts)
      expect(result.failures, name).toHaveLength(0)
      expect(result.sheets, name).toHaveLength(1)
    }
  })

  it('packs the case fixture into two identical groups in full contact', () => {
    const { entities, warnings } = parseDxf(caseDxf)
    expect(warnings).toHaveLength(0)
    resetPartIds()
    const parts = buildParts('case', entities, { mode: 'auto', joinTol: 0.01, curveTol: 0.05 })
    expect(parts).toHaveLength(8)
    const nestParts: NestPart[] = parts.map((p) => ({
      id: p.id,
      rings: p.rings,
      opens: p.opens,
      width: p.width,
      height: p.height,
      area: p.area,
      count: p.count,
    }))
    const result = nest(nestParts, {
      gap: 0,
      margin: 10,
      resolution: null,
      sheetWidth: 1200,
      sheetHeight: 600,
      rotationStep: 90,
      mirror: false,
    })
    expect(result.failures).toHaveLength(0)
    expect(result.placements).toHaveLength(8)
    expect(result.sheets).toHaveLength(1)

    // Bounding boxes, sorted into reading order: the left group, then the right.
    const byId = new Map(nestParts.map((p) => [p.id, p]))
    const boxes = result.placements
      .map((placement) => {
        const pts = placed(byId.get(placement.partId)!, placement).pts
        const xs = pts.map((p) => p.x)
        const ys = pts.map((p) => p.y)
        return { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) }
      })
      .sort((a, b) => Math.round(a.x - b.x) || a.y - b.y)
    const expected = [
      // lower frame at the margin, upper frame resting on it tip to tip
      { x: 10, y: 10, w: 512, h: 270 },
      { x: 10, y: 309, w: 512, h: 270 },
      // panels against the frames' 28.5 mm side wall and on the 28.5 mm base, edge to edge
      { x: 38.5, y: 38.5, w: 184, h: 512 },
      { x: 222.5, y: 38.5, w: 184, h: 512 },
    ]
    // The right-hand group is the same layout exactly one frame width over.
    for (const dx of [0, 512]) {
      for (const expectedBox of expected) {
        const box = boxes.shift()!
        expect(box.x).toBeCloseTo(expectedBox.x + dx, 6)
        expect(box.y).toBeCloseTo(expectedBox.y, 6)
        expect(box.w).toBeCloseTo(expectedBox.w, 6)
        expect(box.h).toBeCloseTo(expectedBox.h, 6)
      }
    }
    expect(result.sheets[0].usedW).toBeCloseTo(10 + 1024 + 10, 6)
    expect(result.sheets[0].usedH).toBeCloseTo(10 + 569 + 10, 6)
    expect(audit(nestParts, result.placements).overlaps).toBe(0)
  }, 120_000)

  // One set of the case fixture fills one sheet as two groups of two
  // half-frames around two panels. Several sets must therefore need one sheet
  // each. They used to need more (4 sheets for 3 sets): spread over a pool of
  // sheets, only the first got the frames placed before the panels, and on
  // the others the panels went down loose with nothing left to enclose them.
  it('needs one sheet per set of the case fixture', () => {
    const { entities } = parseDxf(caseDxf)
    for (const sets of [2, 3, 5]) {
      resetPartIds()
      const parts = buildParts('case', entities, { mode: 'auto', joinTol: 0.01, curveTol: 0.05 })
      const nestParts: NestPart[] = parts.map((p) => ({
        id: p.id,
        rings: p.rings,
        opens: p.opens,
        width: p.width,
        height: p.height,
        area: p.area,
        count: sets,
      }))
      const result = nest(nestParts, {
        gap: 0,
        margin: 10,
        resolution: null,
        sheetWidth: 1200,
        sheetHeight: 600,
        rotationStep: 90,
        mirror: false,
      })
      expect(result.failures, `${sets} sets`).toHaveLength(0)
      expect(result.sheets.map((sheet) => sheet.placed), `${sets} sets`).toEqual(new Array(sets).fill(8))
      // Every sheet holds two complete groups: four half-frames and four panels.
      const byId = new Map(nestParts.map((p) => [p.id, p]))
      for (let sheetIndex = 0; sheetIndex < sets; sheetIndex++) {
        const onSheet = result.placements.filter((placement) => placement.sheet === sheetIndex).map((placement) => byId.get(placement.partId)!)
        expect(onSheet.filter((p) => p.width > p.height), `${sets} sets, sheet ${sheetIndex + 1}`).toHaveLength(4)
      }
    }
  }, 240_000)
})
