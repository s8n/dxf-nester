import { describe, expect, it } from 'vitest'
import caseDxf from './fixtures/case.dxf?raw'
import fancaseDxf from './fixtures/fancase.dxf?raw'
import { parseDxf } from '../src/dxf/parse'
import type { Entity } from '../src/dxf/types'
import { nest } from '../src/nest/core'
import type { NestOptions, NestPart, NestResult } from '../src/nest/core'
import { buildParts, resetPartIds } from '../src/parts'

// Nests of a few fixed jobs, recorded: a change to the engine that moves any
// part by any amount shows up here, wanted or not. If it was wanted, look at
// the new nests (npm run bench:show) and update the record with
// `npx vitest run -u tests/golden.test.ts`.
//
// CI runs this twice, against the committed nest-core/pkg and against one
// rebuilt from the Rust source, which is how a change to the crate that was
// committed without rebuilding the pkg gets caught.

function partsOf(dxf: string, count: number): NestPart[] {
  resetPartIds()
  const { entities } = parseDxf(dxf)
  return buildParts('fixture', entities as Entity[], { mode: 'auto', joinTol: 0.01, curveTol: 0.05 }).map((p) => ({
    id: p.id,
    rings: p.rings,
    opens: p.opens,
    width: p.width,
    height: p.height,
    area: p.area,
    count,
  }))
}

/** FNV-1a over a string, as 8 hex digits. */
function hash(text: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193)
  return (h >>> 0).toString(16).padStart(8, '0')
}

/** What is recorded of a nest: the figures a person can read, and a hash of every placement to the last digit. */
function record(res: NestResult): Record<string, unknown> {
  return {
    placed: res.placements.length,
    sheets: res.sheets.map((s) => `${s.usedW} x ${s.usedH}, ${s.placed} parts`),
    failures: res.failures,
    utilization: res.utilization,
    leftoverScore: res.leftover.score,
    sharedCut: res.sharedCut,
    placements: hash(JSON.stringify(res.placements.map((p) => [p.partId, p.sheet, p.theta, p.mirror, p.tx, p.ty]))),
  }
}

const base: NestOptions = { gap: 0, margin: 0, resolution: null, sheetWidth: null, sheetHeight: null, rotationStep: 90, mirror: false }

describe('recorded nests', () => {
  it('case fixture, three sets on fixed sheets, touching', () => {
    expect(record(nest(partsOf(caseDxf, 3), { ...base, sheetWidth: 600, sheetHeight: 400 }, 16))).toMatchSnapshot()
  })

  it('fan case fixture with spacing and a margin', () => {
    expect(record(nest(partsOf(fancaseDxf, 1), { ...base, gap: 2, margin: 5, sheetWidth: 613, sheetHeight: 613 }, 16))).toMatchSnapshot()
  })

  it('case fixture on a strip, turned in 30 degree steps and mirrored', () => {
    expect(record(nest(partsOf(caseDxf, 1), { ...base, gap: 1.5, sheetWidth: 500, rotationStep: 30, mirror: true }, 8))).toMatchSnapshot()
  })

  it('case fixture on a strip, tightened', () => {
    expect(record(nest(partsOf(caseDxf, 2), { ...base, gap: 1, sheetWidth: 400, squeeze: 3000 }, 8))).toMatchSnapshot()
  })

  it('fan case fixture with no sheet at all', () => {
    expect(record(nest(partsOf(fancaseDxf, 1), { ...base, gap: 3 }, 8))).toMatchSnapshot()
  })

  it('case fixture with no sheet at all, tightened', () => {
    const plain = nest(partsOf(caseDxf, 2), { ...base, gap: 1 }, 8)
    const tight = nest(partsOf(caseDxf, 2), { ...base, gap: 1, squeeze: 3000 }, 8)
    // Else the record would be of a nest tightening left alone.
    expect(tight.sheets[0].usedW * tight.sheets[0].usedH).toBeLessThan(plain.sheets[0].usedW * plain.sheets[0].usedH - 1e-6)
    expect(record(tight)).toMatchSnapshot()
  })
})
