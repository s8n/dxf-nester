import { describe, expect, it } from 'vitest'
import { jobFingerprint, parseEsicup } from '../bench/lib'
import type { Job, Manifest } from '../bench/lib'

const polygon = (id: string, w: number, h: number): string => {
  const corners = [[0, 0], [w, 0], [w, h], [0, h]]
  const segments = corners.map(([x, y], i) => {
    const [endX, endY] = corners[(i + 1) % 4]
    return `<segment n="${i + 1}" x0="${x}" x1="${endX}" y0="${y}" y1="${endY}"/>`
  })
  return `<polygon id="${id}" nVertices="4"><lines>${segments.join('')}</lines></polygon>`
}
const piece = (id: string, idPolygon: string): string =>
  `<piece id="${id}" quantity="1"><orientation><enumeration angle="0"/></orientation><component idPolygon="${idPolygon}" type="0"/></piece>`

describe('ESICUP instances', () => {
  it('turns the pieces with the strip, so that what lay along its length still does', () => {
    // A strip 10 high and open in x, with a piece 30 long and 4 high that may not turn.
    const xml = `<nesting><name>long</name><problem><boards>${piece('board', 'b')}</boards><lot>${piece('long', 'p')}</lot></problem><polygons>${polygon('b', 1000, 10)}${polygon('p', 30, 4)}</polygons></nesting>`
    const instance = parseEsicup(xml)
    expect(instance.stripWidth).toBe(10)
    expect(instance.rotationStep).toBe(0)
    const extent = (values: number[]): number => Math.max(...values) - Math.min(...values)
    // The nester's strip is as wide as x and open in y.
    expect(extent(instance.pieces[0].ring.map((p) => p.x))).toBe(4)
    expect(extent(instance.pieces[0].ring.map((p) => p.y))).toBe(30)
    // Turned, not mirrored: the outline runs the same way round.
    const doubleArea = instance.pieces[0].ring.reduce((sum, p, i, ring) => {
      const following = ring[(i + 1) % ring.length]
      return sum + p.x * following.y - following.x * p.y
    }, 0)
    expect(doubleArea).toBe(240)
  })

  it('does not take over results from before the pieces were turned', () => {
    const job = { id: 'a', title: 'A', kind: '', source: 's', files: ['a.xml'] }
    const manifest = { sources: {}, jobs: [] } as Manifest
    const run = { improve: 200, tighten: true }
    const fingerprint = (format: Job['format']): string => jobFingerprint({ ...job, format } as Job, manifest, run)
    // Both values are from before the fix: only ESICUP jobs were read wrongly.
    expect(fingerprint('esicup')).not.toBe('f300cfa5f52d0f9d')
    expect(fingerprint('dxf')).toBe('08e46e9f36a66fca')
  })
})
