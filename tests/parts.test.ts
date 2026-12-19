import { beforeEach, describe, expect, it } from 'vitest'
import { buildParts, resetPartIds } from '../src/parts'
import type { Entity } from '../src/dxf/types'

const line = (x1: number, y1: number, x2: number, y2: number, layer = '0'): Entity => ({
  type: 'LINE',
  layer,
  a: { x: x1, y: y1 },
  b: { x: x2, y: y2 },
})

const circle = (x: number, y: number, radius: number, layer = '0'): Entity => ({
  type: 'CIRCLE',
  layer,
  center: { x, y },
  r: radius,
})

const opts = { joinTol: 0.01, curveTol: 0.02 }

beforeEach(() => resetPartIds())

describe('part detection', () => {
  it('chains four lines into one closed part', () => {
    const parts = buildParts('t', [line(0, 0, 10, 0), line(10, 0, 10, 10), line(10, 10, 0, 10), line(0, 10, 0, 0)], {
      ...opts,
      mode: 'auto',
    })
    expect(parts).toHaveLength(1)
    expect(parts[0].rings).toHaveLength(1)
    expect(parts[0].area).toBeCloseTo(100, 3)
    expect(parts[0].width).toBeCloseTo(10)
    expect(parts[0].height).toBeCloseTo(10)
  })

  it('chains lines out of order and reversed', () => {
    const parts = buildParts('t', [line(10, 0, 10, 10), line(0, 10, 10, 10), line(0, 0, 10, 0), line(0, 0, 0, 10)], {
      ...opts,
      mode: 'auto',
    })
    expect(parts).toHaveLength(1)
    expect(parts[0].area).toBeCloseTo(100, 3)
  })

  it('auto mode: contained circle becomes a hole', () => {
    const parts = buildParts('t', [circle(5, 5, 5), circle(5, 5, 2)], { ...opts, mode: 'auto' })
    expect(parts).toHaveLength(1)
    expect(parts[0].rings).toHaveLength(2)
    // Net area = big minus small.
    expect(parts[0].area).toBeCloseTo(Math.PI * 25 - Math.PI * 4, 0)
  })

  it('auto mode: loop inside a hole becomes its own part', () => {
    const parts = buildParts('t', [circle(5, 5, 5), circle(5, 5, 3), circle(5, 5, 1)], { ...opts, mode: 'auto' })
    expect(parts).toHaveLength(2)
  })

  it('loop mode: every closed loop is separate', () => {
    const parts = buildParts('t', [circle(5, 5, 5), circle(5, 5, 2)], { ...opts, mode: 'loop' })
    expect(parts).toHaveLength(2)
  })

  it('layer mode groups per layer', () => {
    const parts = buildParts('t', [circle(0, 0, 2, 'A'), circle(10, 0, 2, 'A'), circle(20, 0, 2, 'B')], { ...opts, mode: 'layer' })
    expect(parts).toHaveLength(2)
    const layerA = parts.find((p) => p.name.includes('layer A'))!
    expect(layerA.rings).toHaveLength(2)
  })

  it('entity mode splits everything', () => {
    const parts = buildParts('t', [circle(5, 5, 5), circle(5, 5, 2), line(0, 0, 1, 1)], { ...opts, mode: 'entity' })
    expect(parts).toHaveLength(3)
  })

  it('keeps open chains as parts', () => {
    const parts = buildParts('t', [line(0, 0, 10, 0), line(10, 0, 10, 10)], { ...opts, mode: 'auto' })
    expect(parts).toHaveLength(1)
    expect(parts[0].rings).toHaveLength(0)
    expect(parts[0].opens).toHaveLength(1)
  })

  it('attaches engraving lines inside a loop to that part', () => {
    const parts = buildParts('t', [circle(5, 5, 5), line(4, 5, 6, 5)], { ...opts, mode: 'auto' })
    expect(parts).toHaveLength(1)
    expect(parts[0].opens).toHaveLength(1)
  })

  it('joins endpoints that straddle a rounding boundary', () => {
    // Corners at x = 0.125 / 10.125 sit exactly between two 0.01 buckets; float
    // noise on one endpoint used to drop them into different ones.
    const noise = 1e-13
    const parts = buildParts(
      't',
      [line(0.125, 0, 10.125, 0), line(10.125 - noise, 0, 10.125, 5), line(10.125, 5, 0.125 - noise, 5), line(0.125 - noise, 5, 0.125 - noise, 0)],
      { ...opts, mode: 'auto' }
    )
    expect(parts).toHaveLength(1)
    expect(parts[0].rings).toHaveLength(1)
    expect(parts[0].opens).toHaveLength(0)
  })

  it('does not join endpoints further apart than the tolerance', () => {
    const parts = buildParts('t', [line(0, 0, 10, 0), line(10.02, 0, 10.02, 10)], { ...opts, mode: 'auto' })
    expect(parts).toHaveLength(2)
  })
})
