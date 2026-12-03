import { describe, expect, it } from 'vitest'
import { parseDxf } from '../src/dxf/parse'
import { writeDxf } from '../src/dxf/write'
import type { Entity } from '../src/dxf/types'

function dxfOf(entityLines: string[]): string {
  return ['0', 'SECTION', '2', 'ENTITIES', ...entityLines, '0', 'ENDSEC', '0', 'EOF'].join('\n')
}

describe('dxf parser', () => {
  it('parses LINE, CIRCLE, ARC', () => {
    const text = dxfOf([
      '0', 'LINE', '8', 'cut', '10', '0', '20', '0', '11', '10', '21', '5',
      '0', 'CIRCLE', '8', 'cut', '10', '3', '20', '4', '40', '2.5',
      '0', 'ARC', '8', 'cut', '10', '0', '20', '0', '40', '5', '50', '0', '51', '90',
    ])
    const { entities } = parseDxf(text)
    expect(entities).toHaveLength(3)
    expect(entities[0]).toMatchObject({ type: 'LINE', layer: 'cut', a: { x: 0, y: 0 }, b: { x: 10, y: 5 } })
    expect(entities[1]).toMatchObject({ type: 'CIRCLE', center: { x: 3, y: 4 }, r: 2.5 })
    const arc = entities[2] as Extract<Entity, { type: 'ARC' }>
    expect(arc.start).toBeCloseTo(0)
    expect(arc.end).toBeCloseTo(Math.PI / 2)
  })

  it('parses LWPOLYLINE with bulge and closed flag', () => {
    const text = dxfOf([
      '0', 'LWPOLYLINE', '8', '0', '90', '4', '70', '1',
      '10', '0', '20', '0',
      '10', '10', '20', '0', '42', '1',
      '10', '10', '20', '10',
      '10', '0', '20', '10',
    ])
    const { entities } = parseDxf(text)
    expect(entities).toHaveLength(1)
    const pl = entities[0] as Extract<Entity, { type: 'POLYLINE' }>
    expect(pl.closed).toBe(true)
    expect(pl.verts).toHaveLength(4)
    expect(pl.verts[1].bulge).toBe(1)
  })

  it('expands INSERT with rotation and scale', () => {
    const text = [
      '0', 'SECTION', '2', 'BLOCKS',
      '0', 'BLOCK', '2', 'B1', '10', '0', '20', '0',
      '0', 'LINE', '8', '0', '10', '0', '20', '0', '11', '10', '21', '0',
      '0', 'ENDBLK',
      '0', 'ENDSEC',
      '0', 'SECTION', '2', 'ENTITIES',
      '0', 'INSERT', '2', 'B1', '10', '100', '20', '50', '41', '2', '42', '2', '50', '90',
      '0', 'ENDSEC',
      '0', 'EOF',
    ].join('\n')
    const { entities } = parseDxf(text)
    expect(entities).toHaveLength(1)
    const line = entities[0] as Extract<Entity, { type: 'LINE' }>
    expect(line.a.x).toBeCloseTo(100)
    expect(line.a.y).toBeCloseTo(50)
    // (10,0) scaled x2 then rotated 90° => (0, 20) offset.
    expect(line.b.x).toBeCloseTo(100)
    expect(line.b.y).toBeCloseTo(70)
  })

  it('roundtrips through the writer', () => {
    const entities: Entity[] = [
      { type: 'LINE', layer: 'a', a: { x: 0, y: 0 }, b: { x: 5, y: 5 } },
      { type: 'CIRCLE', layer: 'a', center: { x: 1, y: 2 }, r: 3 },
      {
        type: 'POLYLINE',
        layer: 'b',
        closed: true,
        verts: [
          { x: 0, y: 0, bulge: 0 },
          { x: 10, y: 0, bulge: 0.5 },
          { x: 10, y: 10, bulge: 0 },
        ],
      },
    ]
    const text = writeDxf([{ entities, origin: { x: 0, y: 0 }, theta: 0, mirror: false, t: { x: 0, y: 0 } }], {
      mergeLines: false,
      mergeTol: 0.01,
      curveTol: 0.05,
    })
    const { entities: back } = parseDxf(text)
    expect(back).toHaveLength(3)
    expect(back.map((e) => e.type).sort()).toEqual(['CIRCLE', 'LINE', 'POLYLINE'])
    const pl = back.find((e) => e.type === 'POLYLINE') as Extract<Entity, { type: 'POLYLINE' }>
    expect(pl.closed).toBe(true)
    expect(pl.verts[1].bulge).toBeCloseTo(0.5)
  })

  it('merge option deduplicates coincident segments', () => {
    const entities: Entity[] = [
      { type: 'LINE', layer: 'a', a: { x: 0, y: 0 }, b: { x: 10, y: 0 } },
      { type: 'LINE', layer: 'a', a: { x: 10, y: 0 }, b: { x: 0, y: 0 } }, // reversed duplicate
      { type: 'LINE', layer: 'a', a: { x: 0, y: 5 }, b: { x: 10, y: 5 } },
    ]
    const text = writeDxf([{ entities, origin: { x: 0, y: 0 }, theta: 0, mirror: false, t: { x: 0, y: 0 } }], {
      mergeLines: true,
      mergeTol: 0.05,
      curveTol: 0.05,
    })
    const { entities: back } = parseDxf(text)
    expect(back.filter((e) => e.type === 'LINE')).toHaveLength(2)
  })

  it('merge option trims the shared stretch of partially overlapping lines', () => {
    const write = (entities: Entity[]) =>
      parseDxf(
        writeDxf([{ entities, origin: { x: 0, y: 0 }, theta: 0, mirror: false, t: { x: 0, y: 0 } }], {
          mergeLines: true,
          mergeTol: 0.05,
          curveTol: 0.05,
        })
      ).entities as Extract<Entity, { type: 'LINE' }>[]
    const span = (l: Extract<Entity, { type: 'LINE' }>) => [l.a.y, l.b.y]

    // A short edge lying on a longer, earlier one is dropped entirely.
    let back = write([
      { type: 'LINE', layer: 'a', a: { x: 100, y: 0 }, b: { x: 100, y: 50 } },
      { type: 'LINE', layer: 'b', a: { x: 100, y: 30 }, b: { x: 100, y: 0 } },
    ])
    expect(back).toHaveLength(1)
    expect(span(back[0])).toEqual([0, 50])

    // A longer later edge keeps only its remainder, in its own direction and layer.
    back = write([
      { type: 'LINE', layer: 'a', a: { x: 100, y: 0 }, b: { x: 100, y: 30 } },
      { type: 'LINE', layer: 'b', a: { x: 100, y: 50 }, b: { x: 100, y: 0 } },
    ])
    expect(back).toHaveLength(2)
    expect(back[1].layer).toBe('b')
    expect(span(back[1])).toEqual([50, 30])

    // An earlier edge in the middle of a later one splits it in two.
    back = write([
      { type: 'LINE', layer: 'a', a: { x: 100, y: 20 }, b: { x: 100, y: 30 } },
      { type: 'LINE', layer: 'b', a: { x: 100, y: 0 }, b: { x: 100, y: 50 } },
    ])
    expect(back.map(span)).toEqual([[20, 30], [0, 20], [30, 50]])

    // Lines that only meet end to end, or run parallel beyond the tolerance, stay.
    back = write([
      { type: 'LINE', layer: 'a', a: { x: 100, y: 0 }, b: { x: 100, y: 30 } },
      { type: 'LINE', layer: 'b', a: { x: 100, y: 30 }, b: { x: 100, y: 50 } },
      { type: 'LINE', layer: 'b', a: { x: 100.2, y: 0 }, b: { x: 100.2, y: 50 } },
    ])
    expect(back.map(span)).toEqual([[0, 30], [30, 50], [0, 50]])

    // Works along slanted lines too.
    back = write([
      { type: 'LINE', layer: 'a', a: { x: 0, y: 0 }, b: { x: 30, y: 40 } },
      { type: 'LINE', layer: 'b', a: { x: 15, y: 20 }, b: { x: 60, y: 80 } },
    ])
    expect(back).toHaveLength(2)
    expect(back[1].a.x).toBeCloseTo(30)
    expect(back[1].a.y).toBeCloseTo(40)
    expect(back[1].b).toMatchObject({ x: 60, y: 80 })
  })

  it('remakes layers per group and declares them in a layer table', () => {
    // Two "parts" sharing source layer 0 (one also engraves on a second layer);
    // each group flattens onto its own part layer.
    const partA: Entity[] = [{ type: 'LINE', layer: '0', a: { x: 0, y: 0 }, b: { x: 5, y: 0 } }]
    const partB: Entity[] = [
      { type: 'LINE', layer: '0', a: { x: 0, y: 0 }, b: { x: 3, y: 3 } },
      { type: 'CIRCLE', layer: 'engrave', center: { x: 1, y: 1 }, r: 1 },
    ]
    const text = writeDxf(
      [
        { entities: partA, origin: { x: 0, y: 0 }, theta: 0, mirror: false, t: { x: 0, y: 0 }, layerMap: { '0': 'panel_1' } },
        {
          entities: partB,
          origin: { x: 0, y: 0 },
          theta: 0,
          mirror: false,
          t: { x: 10, y: 0 },
          layerMap: { '0': 'frame_1', engrave: 'frame_1' },
        },
      ],
      { mergeLines: false, mergeTol: 0.01, curveTol: 0.05 },
    )
    const { entities: back } = parseDxf(text)
    expect(back.map((e) => e.layer).sort()).toEqual(['frame_1', 'frame_1', 'panel_1'])
    // The TABLES section declares each used layer with a color.
    const lines = text.split('\n')
    const tableStart = lines.indexOf('TABLES')
    expect(tableStart).toBeGreaterThan(-1)
    const table = lines.slice(tableStart, lines.indexOf('ENTITIES'))
    for (const name of ['panel_1', 'frame_1']) expect(table).toContain(name)
    // Colors assigned per layer.
    expect(table.filter((l) => l === '62')).toHaveLength(2)
  })

  it('applies placement transforms on export', () => {
    const entities: Entity[] = [{ type: 'LINE', layer: 'a', a: { x: 10, y: 10 }, b: { x: 20, y: 10 } }]
    const text = writeDxf(
      [{ entities, origin: { x: 10, y: 10 }, theta: Math.PI / 2, mirror: false, t: { x: 100, y: 100 } }],
      { mergeLines: false, mergeTol: 0.01, curveTol: 0.05 },
    )
    const { entities: back } = parseDxf(text)
    const line = back[0] as Extract<Entity, { type: 'LINE' }>
    expect(line.a.x).toBeCloseTo(100)
    expect(line.a.y).toBeCloseTo(100)
    expect(line.b.x).toBeCloseTo(100)
    expect(line.b.y).toBeCloseTo(110)
  })
})
