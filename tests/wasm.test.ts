import { readFileSync } from 'node:fs'
import { beforeAll, describe, expect, it } from 'vitest'
import { betterPass as wasmBetterPass, initSync, nest as wasmNest, NestSession } from '../nest-core/pkg/nest_core'
import {
  MAX_BALANCE_ROUNDS,
  betterPass,
  createNestContext,
  finalizeNest,
  improveFrom,
  nest,
  planBalanced,
  planImprove,
  planStage1,
  runPassSpec,
} from '../src/nest/nester'
import type { NestOptions, NestPart, PassResult, PassSpec } from '../src/nest/nester'
import { rotationsJson, wasmRaster } from '../src/nest/wasm-raster'
import { parseDxf } from '../src/dxf/parse'
import { buildParts, resetPartIds } from '../src/parts'
import fancaseDxf from './fixtures/fancase.dxf?raw'

// The Rust core and the TypeScript engine must agree bit for bit: the same
// plans, the same pass results (grid search, exact positioning, scoring), the
// same finished nest. Each scenario plans and runs every pass on both, folds
// the results the way the app does, finalizes, and then nests start to finish
// on each side.

beforeAll(() => {
  const bytes = readFileSync(new URL('../nest-core/pkg/nest_core_bg.wasm', import.meta.url))
  initSync({ module: bytes })
})

function rectPart(id: number, w: number, h: number, count = 1): NestPart {
  const rings = [
    [
      { x: 0, y: 0 },
      { x: w, y: 0 },
      { x: w, y: h },
      { x: 0, y: h },
    ],
  ]
  return { id, rings, opens: [], width: w, height: h, area: w * h, count }
}

/** A spec as data: both sides leave a flag out where the other says false. */
function plain(specs: PassSpec[]): unknown[] {
  return specs.map((s) => ({ order: s.order, policy: s.policy, assign: s.assign ?? null, settle: !!s.settle, fill: !!s.fill, stack: !!s.stack }))
}

/** Layouts tried after the planned passes, in the scenarios below. */
const IMPROVE = 16

/** Run the full staged flow on both engines, comparing plan by plan and pass by pass. */
function compareEngines(parts: NestPart[], opts: NestOptions): { ts: PassResult; passes: number } {
  const ctx = createNestContext(parts, opts)!
  expect(ctx).not.toBeNull()
  const session = new NestSession(JSON.stringify(parts), JSON.stringify(opts), rotationsJson(ctx))
  expect(session.instanceCount()).toBe(ctx.instances.length)

  let passes = 0
  let best: PassResult | null = null
  let bestSpec: PassSpec | null = null
  const runBoth = (specs: PassSpec[], planned: string): void => {
    expect(plain(JSON.parse(planned) as PassSpec[])).toEqual(plain(specs))
    for (const spec of specs) {
      const ts = runPassSpec(ctx, spec)
      expect(JSON.parse(session.runPass(JSON.stringify(spec), undefined))).toEqual(ts)
      // The grid engine alone, under the TypeScript pass driver.
      expect(runPassSpec(ctx, spec, undefined, wasmRaster(session))).toEqual(ts)
      passes++
      if (best) expect(wasmBetterPass(JSON.stringify(ts), JSON.stringify(best))).toBe(betterPass(ts, best))
      if (!best || betterPass(ts, best)) {
        best = ts
        bestSpec = spec
      }
    }
  }

  runBoth(planStage1(ctx), session.planStage1())
  for (let round = 0; round < MAX_BALANCE_ROUNDS; round++) {
    const sheets = best!.sheets.length
    runBoth(planBalanced(ctx, best!), session.planBalanced(JSON.stringify(best)))
    if (best!.sheets.length >= sheets) break
  }
  for (let tried = 0; tried < IMPROVE; tried += 8) {
    const from = improveFrom(tried, IMPROVE) ? bestSpec : null
    runBoth(planImprove(ctx, best!, tried, 8, from), session.planImprove(JSON.stringify(best), tried, 8, from ? JSON.stringify(from) : ''))
  }
  // The finished nest: tidied, compacted and measured.
  expect(JSON.parse(session.finalize(JSON.stringify(best)))).toEqual(finalizeNest(ctx, best!))
  session.free()
  // And start to finish, each side working out the orientations itself.
  expect(JSON.parse(wasmNest(JSON.stringify(parts), JSON.stringify(opts), IMPROVE))).toEqual(nest(parts, opts, undefined, {}, IMPROVE))
  return { ts: best!, passes }
}

describe('wasm engine equivalence', () => {
  it('matches the TS engine on mixed rectangles (fixed sheets)', () => {
    const parts = [rectPart(1, 70, 70, 2), rectPart(2, 30, 30, 4), rectPart(3, 45, 20, 3)]
    const { passes } = compareEngines(parts, {
      gap: 0,
      margin: 0,
      resolution: 0.25,
      sheetWidth: 102,
      sheetHeight: 102,
      rotationStep: 90,
      mirror: false,
    })
    expect(passes).toBeGreaterThan(1)
  })

  it('matches the TS engine with rotation, mirror, margin and auto sheet', () => {
    const lShape: NestPart = {
      id: 1,
      rings: [
        [
          { x: 0, y: 0 },
          { x: 30, y: 0 },
          { x: 30, y: 8 },
          { x: 8, y: 8 },
          { x: 8, y: 22 },
          { x: 0, y: 22 },
        ],
      ],
      opens: [],
      width: 30,
      height: 22,
      area: 30 * 8 + 14 * 8,
      count: 4,
    }
    compareEngines([lShape, rectPart(2, 20, 12, 3)], {
      gap: 1.5,
      margin: 2,
      resolution: null,
      sheetWidth: null,
      sheetHeight: null,
      rotationStep: 45,
      mirror: true,
    })
  })

  it('matches the TS engine on a tight hole under a height limit, many copies', () => {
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
      count: 5,
    }
    const { passes } = compareEngines([frame, rectPart(2, 55, 46, 5), rectPart(3, 12, 9, 40)], {
      gap: 1.4,
      margin: 0,
      resolution: 1,
      sheetWidth: 230,
      sheetHeight: 160,
      rotationStep: 90,
      mirror: false,
    })
    expect(passes).toBeGreaterThan(1)
  })

  it('matches the TS engine on the fan case fixture and packs 2 sheets', () => {
    const { entities } = parseDxf(fancaseDxf)
    resetPartIds()
    const parts = buildParts('fancase', entities, { mode: 'auto', joinTol: 0.01, curveTol: 0.05 })
    const nestParts: NestPart[] = parts.map((p) => ({
      id: p.id,
      rings: p.rings,
      opens: p.opens,
      width: p.width,
      height: p.height,
      area: p.area,
      count: p.count,
    }))
    const opts: NestOptions = {
      gap: 2,
      margin: 0,
      resolution: null,
      sheetWidth: 613,
      sheetHeight: 613,
      rotationStep: 90,
      mirror: false,
    }
    const { ts } = compareEngines(nestParts, opts)
    const ctx = createNestContext(nestParts, opts)!
    const final = finalizeNest(ctx, ts)
    expect(final.failures).toHaveLength(0)
    expect(final.placements).toHaveLength(8)
    expect(final.sheets).toHaveLength(2)
  }, 240_000)

  it('matches the TS engine on slanted, round and open outlines off the pixel grid', () => {
    const round = Array.from({ length: 40 }, (_, k) => ({
      x: 11.3 + 11.3 * Math.cos((k / 40) * 2 * Math.PI),
      y: 11.3 + 11.3 * Math.sin((k / 40) * 2 * Math.PI),
    }))
    const parts: NestPart[] = [
      { id: 1, rings: [[{ x: 0, y: 0 }, { x: 40.7, y: 0 }, { x: 13, y: 33.3 }]], opens: [], width: 40.7, height: 33.3, area: 677, count: 5 },
      { id: 2, rings: [round], opens: [], width: 22.6, height: 22.6, area: 400, count: 6 },
      { id: 3, rings: [], opens: [[{ x: 0, y: 30 }, { x: 0, y: 0 }, { x: 50, y: 0 }, { x: 50, y: 30 }]], width: 50, height: 30, area: 375, count: 3 },
      { id: 4, rings: [], opens: [[{ x: 0, y: 0 }, { x: 0, y: 47 }]], width: 0, height: 47, area: 1e-9, count: 4 },
      rectPart(5, 30, 15, 6),
    ]
    for (const gap of [0, 1.3]) {
      compareEngines(parts, { gap, margin: 3, resolution: 0.37, sheetWidth: 150, sheetHeight: 121.7, rotationStep: 30, mirror: true })
    }
    // Parts drawn askew get a squared-up orientation; both engines must use the same angle.
    const turned = (id: number, w: number, h: number, degrees: number, count: number): NestPart => {
      const c = Math.cos((degrees * Math.PI) / 180)
      const s = Math.sin((degrees * Math.PI) / 180)
      const pts = [[0, 0], [w, 0], [w, h], [0, h]].map(([x, y]) => ({ x: x * c - y * s, y: x * s + y * c }))
      const minX = Math.min(...pts.map((p) => p.x))
      const minY = Math.min(...pts.map((p) => p.y))
      const ring = pts.map((p) => ({ x: p.x - minX, y: p.y - minY }))
      return { id, rings: [ring], opens: [], width: Math.max(...ring.map((p) => p.x)), height: Math.max(...ring.map((p) => p.y)), area: w * h, count }
    }
    compareEngines([turned(7, 61.3, 17.7, 23.4, 5), turned(8, 30, 30, 51.9, 4), rectPart(9, 25, 12, 5)], {
      gap: 1,
      margin: 0,
      resolution: null,
      sheetWidth: 130,
      sheetHeight: 90,
      rotationStep: 90,
      mirror: false,
    })
    // A sheet filled with nothing to spare: settle passes search past the far edges.
    compareEngines([rectPart(6, 59.5, 59.5, 103)], { gap: 0.5, margin: 0, resolution: null, sheetWidth: 600, sheetHeight: 600, rotationStep: 0, mirror: false })
    // A resolution finer than the grid cap: both engines must clamp it the same way.
    compareEngines([rectPart(5, 30, 15, 6)], { gap: 0.2, margin: 0, resolution: 0.001, sheetWidth: 150, sheetHeight: 400, rotationStep: 90, mirror: false })
  }, 240_000)

  it('matches the TS engine on fill passes (parts into a frame\'s window)', () => {
    const rings = [
      [{ x: 0, y: 0 }, { x: 200, y: 0 }, { x: 200, y: 120 }, { x: 0, y: 120 }],
      [{ x: 20, y: 20 }, { x: 20, y: 100 }, { x: 180, y: 100 }, { x: 180, y: 20 }],
    ]
    const frame: NestPart = { id: 1, rings, opens: [], width: 200, height: 120, area: 200 * 120 - 160 * 80, count: 2 }
    const { ts } = compareEngines([frame, rectPart(2, 30, 30, 9), rectPart(3, 90, 12, 5)], {
      gap: 2, margin: 3, resolution: 0.5, sheetWidth: 300, sheetHeight: 150, rotationStep: 90, mirror: false,
    })
    expect(ts.failures).toHaveLength(0)
    // Stage 1 includes stack passes, so the compare above covered them; a job
    // where stacking wins: two frames that otherwise stagger.
    expect(planStage1(createNestContext([frame], { gap: 2, margin: 3, resolution: 0.5, sheetWidth: 300, sheetHeight: 150, rotationStep: 90, mirror: false })!).some((sp) => sp.stack)).toBe(true)
  })
})
