import { describe, expect, it } from 'vitest'
import { parseDxf } from '../src/dxf/parse'
import { sampleEntityPoints } from '../src/dxf/transform'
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
    const polyline = entities[0] as Extract<Entity, { type: 'POLYLINE' }>
    expect(polyline.closed).toBe(true)
    expect(polyline.verts).toHaveLength(4)
    expect(polyline.verts[1].bulge).toBe(1)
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

  it('keeps the fitted curve of a spline-fit POLYLINE and drops its control frame', () => {
    const vertex = (x: number, y: number, flag: number) => ['0', 'VERTEX', '8', '0', '10', String(x), '20', String(y), '70', String(flag)]
    const text = dxfOf([
      '0', 'POLYLINE', '8', '0', '66', '1', '70', '5',
      ...vertex(0, 0, 16), ...vertex(10, 0, 16), ...vertex(10, 10, 16), ...vertex(0, 10, 16),
      ...vertex(1, 1, 8), ...vertex(5, 0.5, 8), ...vertex(9, 1, 8), ...vertex(9, 9, 8), ...vertex(1, 9, 8),
      '0', 'SEQEND',
    ])
    const { entities } = parseDxf(text)
    expect(entities).toHaveLength(1)
    const polyline = entities[0] as Extract<Entity, { type: 'POLYLINE' }>
    expect(polyline.closed).toBe(true)
    expect(polyline.verts.map((p) => [p.x, p.y])).toEqual([[1, 1], [5, 0.5], [9, 1], [9, 9], [1, 9]])
  })

  it('applies a flipped extrusion only to entities stored in object coordinates', () => {
    const flip = ['210', '0', '220', '0', '230', '-1']
    const { entities } = parseDxf(
      dxfOf([
        '0', 'LINE', '8', '0', '10', '1', '20', '2', '11', '5', '21', '2', ...flip,
        '0', 'CIRCLE', '8', '0', '10', '3', '20', '4', '40', '1', ...flip,
        '0', 'ARC', '8', '0', '10', '3', '20', '4', '40', '1', '50', '0', '51', '90', ...flip,
        '0', 'ELLIPSE', '8', '0', '10', '3', '20', '4', '11', '2', '21', '0', '40', '0.5', '41', '0', '42', '1', ...flip,
      ])
    )
    // LINE points are world coordinates: unchanged.
    expect(entities[0]).toMatchObject({ a: { x: 1, y: 2 }, b: { x: 5, y: 2 } })
    // CIRCLE / ARC live in the mirrored object system.
    expect(entities[1]).toMatchObject({ center: { x: -3, y: 4 } })
    const arc = entities[2] as Extract<Entity, { type: 'ARC' }>
    expect(arc.center).toMatchObject({ x: -3, y: 4 })
    expect(arc.start).toBeCloseTo(Math.PI / 2)
    expect(arc.end).toBeCloseTo(Math.PI)
    // ELLIPSE keeps its world centre and axis; only its direction reverses.
    expect(entities[3]).toMatchObject({ center: { x: 3, y: 4 }, major: { x: 2, y: 0 }, start: -1, end: -0 })
  })

  it('mirrors an INSERT with a flipped extrusion', () => {
    const text = [
      '0', 'SECTION', '2', 'BLOCKS',
      '0', 'BLOCK', '2', 'B', '10', '0', '20', '0',
      '0', 'LINE', '8', '0', '10', '0', '20', '0', '11', '2', '21', '1',
      '0', 'ENDBLK',
      '0', 'ENDSEC',
      '0', 'SECTION', '2', 'ENTITIES',
      '0', 'INSERT', '8', '0', '2', 'B', '10', '10', '20', '5', '50', '90', '210', '0', '220', '0', '230', '-1',
      '0', 'ENDSEC', '0', 'EOF',
    ].join('\n')
    const { entities } = parseDxf(text)
    expect(entities).toHaveLength(1)
    // In object coordinates: (2,1) turned 90 degrees is (-1,2), plus (10,5) = (9,7); mirrored in X = (-9,7).
    const line = entities[0] as Extract<Entity, { type: 'LINE' }>
    expect(line.a.x).toBeCloseTo(-10)
    expect(line.a.y).toBeCloseTo(5)
    expect(line.b.x).toBeCloseTo(-9)
    expect(line.b.y).toBeCloseTo(7)
  })

  it('drops entities with invalid numbers or no geometry, and says so', () => {
    const { entities, warnings } = parseDxf(
      dxfOf([
        '0', 'LINE', '8', '0', '10', 'abc', '20', '0', '11', '5', '21', '5',
        '0', 'CIRCLE', '8', '0', '10', '1', '20', '1', '40', 'NaN',
        '0', 'LINE', '8', '0', '10', '0', '20', '0', '11', '5', '21', '5',
        // A spline given only by fit points (11/21): nothing to evaluate.
        '0', 'SPLINE', '8', '0', '70', '8', '71', '3', '11', '0', '21', '0', '11', '5', '21', '5', '11', '9', '21', '0',
        '0', 'LINE', '8', '0', '10', '0', '20', '0',
        '0', 'TEXT', '8', '0', '10', '0', '20', '0', '1', 'hello',
        '0', 'POINT', '8', '0', '10', '0', '20', '0',
      ])
    )
    expect(entities).toHaveLength(1)
    expect(warnings).toEqual([
      'Skipped 1× unsupported entity TEXT',
      'Skipped 1× SPLINE without usable 2D geometry (missing data, 3D, mesh or fit-point-only)',
      'Skipped 1× LINE without usable 2D geometry (missing data, 3D, mesh or fit-point-only)',
      'Skipped 1× LINE with invalid numbers',
      'Skipped 1× CIRCLE with invalid numbers',
    ])
  })

  it('gives block entities on layer 0 the layer of their INSERT', () => {
    const text = [
      '0', 'SECTION', '2', 'BLOCKS',
      '0', 'BLOCK', '2', 'B', '10', '0', '20', '0',
      '0', 'LINE', '8', '0', '10', '0', '20', '0', '11', '2', '21', '1',
      '0', 'LINE', '8', 'ENGRAVE', '10', '0', '20', '0', '11', '1', '21', '1',
      '0', 'ENDBLK',
      '0', 'ENDSEC',
      '0', 'SECTION', '2', 'ENTITIES',
      '0', 'INSERT', '8', 'CUT', '2', 'B', '10', '10', '20', '5',
      '0', 'INSERT', '8', '0', '2', 'B', '10', '20', '20', '5', '41', '2', '42', '3',
      '0', 'ENDSEC', '0', 'EOF',
    ].join('\n')
    const { entities } = parseDxf(text)
    // Layer 0 follows the insert (CUT, then 0 itself); an explicit layer stays.
    expect(entities.map((e) => e.layer)).toEqual(['CUT', 'ENGRAVE', '0', 'ENGRAVE'])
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
    const polyline = back.find((e) => e.type === 'POLYLINE') as Extract<Entity, { type: 'POLYLINE' }>
    expect(polyline.closed).toBe(true)
    expect(polyline.verts[1].bulge).toBeCloseTo(0.5)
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

  it('merge option only drops arcs and circles that really coincide', () => {
    const deg = Math.PI / 180
    const arc = (cx: number, radius: number, startDeg: number, endDeg: number): Entity => ({
      type: 'ARC', layer: 'a', center: { x: cx, y: 0 }, r: radius, start: startDeg * deg, end: endDeg * deg,
    })
    const write = (entities: Entity[]) =>
      parseDxf(
        writeDxf([{ entities, origin: { x: 0, y: 0 }, theta: 0, mirror: false, t: { x: 0, y: 0 } }], {
          mergeLines: true,
          mergeTol: 0.05,
          curveTol: 0.05,
        })
      ).entities
    // Ends 0.7 apart along a radius-100 arc: different arcs, both kept.
    expect(write([arc(0, 100, 0, 10), arc(0, 100, 0, 10.4)])).toHaveLength(2)
    // The same arc with float noise, its centre sitting on a tolerance-cell boundary: one kept.
    expect(write([arc(0.025, 100, 0, 10), arc(0.025 - 1e-12, 100, 360, 10 + 1e-9)])).toHaveLength(1)
    // Circles: same centre and radius merge, a different radius does not.
    const circle = (radius: number): Entity => ({ type: 'CIRCLE', layer: 'a', center: { x: 0.025, y: 0.075 }, r: radius })
    expect(write([circle(5), circle(5 + 1e-12), circle(5.2)])).toHaveLength(2)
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
    const span = (line: Extract<Entity, { type: 'LINE' }>) => [line.a.y, line.b.y]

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
    expect(table.filter((line) => line === '62')).toHaveLength(2)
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

  it('writes each group as a block of its own, placed by one insert', () => {
    const square = (layer: string): Entity[] => [
      { type: 'POLYLINE', layer, closed: true, verts: [{ x: 0, y: 0, bulge: 0 }, { x: 10, y: 0, bulge: 0 }, { x: 10, y: 10, bulge: 0 }, { x: 0, y: 10, bulge: 0 }] },
      { type: 'CIRCLE', layer, center: { x: 5, y: 5 }, r: 2 },
    ]
    const groups = [
      { entities: square('a'), origin: { x: 0, y: 0 }, theta: 0, mirror: false, t: { x: 0, y: 0 }, blockName: 'left' },
      { entities: square('b'), origin: { x: 0, y: 0 }, theta: Math.PI / 2, mirror: false, t: { x: 30, y: 0 }, blockName: 'right' },
    ]
    const options = { mergeLines: false, mergeTol: 0.01, curveTol: 0.05 }
    const text = writeDxf(groups, { ...options, blocks: true })
    const lines = text.split('\n')
    // Two blocks, two inserts, and nothing loose in the ENTITIES section.
    expect(lines.filter((line) => line === 'BLOCK')).toHaveLength(2)
    const drawn = lines.slice(lines.lastIndexOf('ENTITIES'))
    expect(drawn.filter((line) => line === 'INSERT')).toHaveLength(2)
    expect(drawn.filter((line) => line === 'POLYLINE' || line === 'CIRCLE')).toHaveLength(0)
    // Read back, it is the same drawing as without blocks.
    const withBlocks = parseDxf(text)
    expect(withBlocks.warnings).toEqual([])
    expect(withBlocks.entities).toEqual(parseDxf(writeDxf(groups, options)).entities)
  })

  it('keeps merged lines in the block of the part they stayed with', () => {
    // Two 10 x 10 squares side by side: the shared edge stays with the first.
    const square: Entity[] = [
      { type: 'POLYLINE', layer: '0', closed: true, verts: [{ x: 0, y: 0, bulge: 0 }, { x: 10, y: 0, bulge: 0 }, { x: 10, y: 10, bulge: 0 }, { x: 0, y: 10, bulge: 0 }] },
    ]
    const text = writeDxf(
      [
        { entities: square, origin: { x: 0, y: 0 }, theta: 0, mirror: false, t: { x: 0, y: 0 }, blockName: 'first' },
        { entities: square, origin: { x: 0, y: 0 }, theta: 0, mirror: false, t: { x: 10, y: 0 }, blockName: 'second' },
      ],
      { mergeLines: true, mergeTol: 0.01, curveTol: 0.05, blocks: true },
    )
    const lines = text.split('\n')
    const linesIn = (name: string): number => {
      const start = lines.findIndex((line, index) => line === 'BLOCK' && lines.slice(index, index + 6).includes(name))
      return lines.slice(start, lines.indexOf('ENDBLK', start)).filter((line) => line === 'LINE').length
    }
    expect(linesIn('first')).toBe(4)
    expect(linesIn('second')).toBe(3)
    expect(parseDxf(text).entities).toHaveLength(7)
  })

  const lineAt = (x: number, extra: string[] = []) => ['0', 'LINE', '8', '0', ...extra, '10', String(x), '20', '0', '11', String(x + 1), '21', '0']

  it('leaves out hidden entities and the paper-space layout, and says so', () => {
    const { entities, warnings } = parseDxf(dxfOf([...lineAt(0), ...lineAt(10, ['60', '1']), ...lineAt(20, ['67', '1']), ...lineAt(30, ['67', '0', '60', '0'])]))
    expect(entities.map((e) => (e.type === 'LINE' ? e.a.x : NaN))).toEqual([0, 30])
    expect(warnings.join(' ')).toMatch(/1 hidden entity.*1 paper-space entity/)
  })

  it('reads a drawing made in paper space alone', () => {
    const { entities, warnings } = parseDxf(dxfOf(lineAt(20, ['67', '1'])))
    expect(entities).toHaveLength(1)
    expect(warnings).toEqual([])
  })

  it('reports the unit a file declares, 0 for none', () => {
    const header = ['0', 'SECTION', '2', 'HEADER', '9', '$ACADVER', '1', 'AC1015', '9', '$INSUNITS', '70', '1', '0', 'ENDSEC'].join('\n')
    expect(parseDxf(header + '\n' + dxfOf(lineAt(0))).units).toBe(1)
    expect(parseDxf(header + '\n' + dxfOf(lineAt(0))).entities).toHaveLength(1)
    expect(parseDxf(dxfOf(lineAt(0))).units).toBe(0)
  })

  it('names the unit in a comment that reads back cleanly', () => {
    const { entities } = parseDxf(dxfOf(lineAt(0)))
    const text = writeDxf([{ entities, origin: { x: 0, y: 0 }, theta: 0, mirror: false, t: { x: 0, y: 0 } }], { mergeLines: false, mergeTol: 0.05, curveTol: 0.05, units: 'millimetres' })
    expect(text.startsWith('999\nDrawing unit: millimetres\n0\nSECTION\n')).toBe(true)
    expect(parseDxf(text).entities).toEqual(entities)
  })

  it('samples a spline to the curve tolerance, however few control points it has', () => {
    const arch: Entity = { type: 'SPLINE', layer: '0', degree: 3, closed: false, ctrl: [{ x: 0, y: 0 }, { x: 0, y: 1300 }, { x: 1200, y: 1300 }, { x: 1200, y: 0 }], knots: [0, 0, 0, 0, 1, 1, 1, 1] }
    // The curve itself, a cubic Bezier.
    const at = (t: number) => ({ x: 1200 * (3 * t * t * (1 - t) + t ** 3), y: 1300 * 3 * t * (1 - t) })
    for (const tol of [0.5, 0.05]) {
      const { pts } = sampleEntityPoints(arch, tol)
      let worst = 0
      for (let i = 0; i <= 5000; i++) {
        const p = at(i / 5000)
        let nearest = Infinity
        for (let j = 1; j < pts.length; j++) {
          const a = pts[j - 1]
          const dx = pts[j].x - a.x
          const dy = pts[j].y - a.y
          const along = Math.min(1, Math.max(0, ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy)))
          nearest = Math.min(nearest, Math.hypot(p.x - a.x - along * dx, p.y - a.y - along * dy))
        }
        worst = Math.max(worst, nearest)
      }
      expect(worst, `tolerance ${tol}`).toBeLessThan(tol * 1.05)
    }
  })
})
