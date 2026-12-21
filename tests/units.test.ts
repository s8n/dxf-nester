import { describe, expect, it } from 'vitest'
import type { Entity } from '../src/dxf/types'
import { buildParts } from '../src/parts'
import { commonUnit, drawingSize, fitTolerances, unitConflict } from '../src/units'

const tolerances = { joinTol: 0.01, curveTol: 0.05 }

describe('units', () => {
  it('points out files in different units, and only those', () => {
    const files = [{ name: 'a', units: 4 }, { name: 'b', units: 0 }, { name: 'c', units: 4 }]
    expect(unitConflict(files)).toBeNull()
    expect(unitConflict([...files, { name: 'd', units: 1 }])).toMatch(/a, c in millimetres; d in inches/)
  })

  it('knows the common unit only when the files agree', () => {
    expect(commonUnit([0, 4, 4])).toBe('millimetres')
    expect(commonUnit([1, 4])).toBeNull()
    expect(commonUnit([0, 0])).toBeNull()
  })

  it('leaves tolerances alone except for a drawing in metres', () => {
    expect(fitTolerances(300, tolerances)).toEqual(tolerances)
    expect(fitTolerances(0, tolerances)).toEqual(tolerances)
    expect(fitTolerances(0.6, tolerances).joinTol).toBeLessThan(0.0001)
  })

  it('keeps a plate and its holes apart in a drawing in metres', () => {
    // A 300 x 200 mm plate with two 8 mm slots, the ends of each 5 mm apart.
    const line = (x0: number, y0: number, x1: number, y1: number): Entity => ({ type: 'LINE', layer: '0', a: { x: x0, y: y0 }, b: { x: x1, y: y1 } })
    const box = (x: number, y: number, w: number, h: number): Entity[] => [line(x, y, x + w, y), line(x + w, y, x + w, y + h), line(x + w, y + h, x, y + h), line(x, y + h, x, y)]
    const entities = [...box(0, 0, 0.3, 0.2), ...box(0.05, 0.05, 0.008, 0.005), ...box(0.1, 0.05, 0.008, 0.005)]
    const parts = buildParts('plate', entities, { mode: 'auto', ...fitTolerances(drawingSize(entities), tolerances) })
    expect(parts).toHaveLength(1)
    expect(parts[0].rings).toHaveLength(3)
    expect(parts[0].area).toBeCloseTo(0.3 * 0.2 - 2 * 0.008 * 0.005, 9)
  })
})
