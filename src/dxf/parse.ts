import type { Pt } from '../geom'
import type { Entity, PolyVertex } from './types'
import { transformEntity, transformEntityAffine, xfPt } from './transform'

interface Pair {
  code: number
  value: string
}

interface InsertEntity {
  type: 'INSERT'
  layer: string
  block: string
  at: Pt
  sx: number
  sy: number
  rotation: number // radians
  cols: number
  rows: number
  colSpacing: number
  rowSpacing: number
}

type ParsedEntity = Entity | InsertEntity

interface Block {
  base: Pt
  entities: ParsedEntity[]
}

export interface ParseResult {
  entities: Entity[]
  warnings: string[]
  /** $INSUNITS, the drawing unit the file declares (4 = millimetres, see
   * units.ts); 0 if it declares none. Coordinates are never converted. */
  units: number
}

const CURVE_TOL = 0.01 // only used for degenerate transform fallbacks during parsing

export function parseDxf(text: string): ParseResult {
  const pairs = tokenize(text)
  const warnings: string[] = []
  const blocks = new Map<string, Block>()
  const model: ParsedEntity[] = []
  const paper: ParsedEntity[] = []
  let units = 0
  const skipped: Skipped = { unsupported: new Map(), unreadable: new Map(), invalid: new Map(), hidden: 0 }

  let i = 0
  const n = pairs.length
  while (i < n) {
    const pair = pairs[i]
    if (pair.code === 0 && pair.value === 'SECTION') {
      const name = i + 1 < n && pairs[i + 1].code === 2 ? pairs[i + 1].value : ''
      i += 2
      if (name === 'ENTITIES') {
        i = parseEntityList(pairs, i, 'ENDSEC', model, skipped, paper)
      } else if (name === 'HEADER') {
        for (; i < n && !(pairs[i].code === 0 && pairs[i].value === 'ENDSEC'); i++) {
          if (pairs[i].code === 9 && pairs[i].value === '$INSUNITS' && pairs[i + 1]?.code === 70) units = parseInt(pairs[i + 1].value, 10) || 0
        }
      } else if (name === 'BLOCKS') {
        i = parseBlocks(pairs, i, blocks, skipped)
      } else {
        while (i < n && !(pairs[i].code === 0 && pairs[i].value === 'ENDSEC')) i++
      }
    }
    i++
  }

  for (const [type, count] of skipped.unsupported) warnings.push(`Skipped ${count}× unsupported entity ${type}`)
  for (const [type, count] of skipped.unreadable) {
    warnings.push(`Skipped ${count}× ${type} without usable 2D geometry (missing data, 3D, mesh or fit-point-only)`)
  }
  for (const [type, count] of skipped.invalid) warnings.push(`Skipped ${count}× ${type} with invalid numbers`)
  if (skipped.hidden > 0) warnings.push(`Left out ${skipped.hidden} hidden entit${skipped.hidden === 1 ? 'y' : 'ies'}`)
  // Paper space holds the print layout (title block, sheet frame), not parts;
  // but a drawing with nothing else was made there.
  const top = model.length > 0 ? model : paper
  if (model.length > 0 && paper.length > 0) warnings.push(`Left out the print layout (${paper.length} paper-space entit${paper.length === 1 ? 'y' : 'ies'})`)

  const out: Entity[] = []
  expandInto(out, top, blocks, 0, warnings)
  if (out.length === 0) warnings.push('No usable entities found (supported: LINE, ARC, CIRCLE, LWPOLYLINE, POLYLINE, ELLIPSE, SPLINE, INSERT)')
  return { entities: out, warnings, units }
}

/** Entities left out of the result, counted per type for the warnings. */
interface Skipped {
  /** Entity types this parser does not handle. */
  unsupported: Map<string, number>
  /** Supported types that yielded no geometry. */
  unreadable: Map<string, number>
  /** Entities with a coordinate, radius, angle or scale that is not a finite number. */
  invalid: Map<string, number>
  /** Entities marked invisible. */
  hidden: number
}

const bump = (counts: Map<string, number>, type: string): void => void counts.set(type, (counts.get(type) ?? 0) + 1)

/** True if every number anywhere in the value is finite. */
function allFinite(value: unknown): boolean {
  if (typeof value === 'number') return Number.isFinite(value)
  if (Array.isArray(value)) return value.every(allFinite)
  if (value && typeof value === 'object') return Object.values(value).every(allFinite)
  return true
}

function tokenize(text: string): Pair[] {
  const lines = text.split(/\r\n|\r|\n/)
  const pairs: Pair[] = []
  for (let i = 0; i + 1 < lines.length; i += 2) {
    const code = parseInt(lines[i].trim(), 10)
    if (Number.isNaN(code)) continue
    pairs.push({ code, value: lines[i + 1].trim() })
  }
  return pairs
}

function parseBlocks(pairs: Pair[], i: number, blocks: Map<string, Block>, skipped: Skipped): number {
  const n = pairs.length
  while (i < n && !(pairs[i].code === 0 && pairs[i].value === 'ENDSEC')) {
    if (pairs[i].code === 0 && pairs[i].value === 'BLOCK') {
      i++
      let name = ''
      const base: Pt = { x: 0, y: 0 }
      while (i < n && pairs[i].code !== 0) {
        const pair = pairs[i]
        if (pair.code === 2) name = pair.value
        else if (pair.code === 10) base.x = parseFloat(pair.value)
        else if (pair.code === 20) base.y = parseFloat(pair.value)
        i++
      }
      const entities: ParsedEntity[] = []
      i = parseEntityList(pairs, i, 'ENDBLK', entities, skipped)
      if (name) blocks.set(name, { base, entities })
    }
    i++
  }
  return i
}

/** The entity's first integer under `code`, or 0. */
function flagOf(pairs: Pair[], start: number, end: number, code: number): number {
  for (let i = start; i < end; i++) if (pairs[i].code === code) return parseInt(pairs[i].value, 10) || 0
  return 0
}

/**
 * Parses entities until pairs[i] is (0, terminator). Returns index of the
 * terminator. With `paper`, paper-space entities go there instead of `out`.
 */
function parseEntityList(pairs: Pair[], i: number, terminator: string, out: ParsedEntity[], skipped: Skipped, paper?: ParsedEntity[]): number {
  const n = pairs.length
  while (i < n) {
    const pair = pairs[i]
    if (pair.code !== 0) {
      i++
      continue
    }
    if (pair.value === terminator) return i
    const type = pair.value
    // Collect this entity's pairs (POLYLINE also swallows VERTEX/SEQEND).
    const start = i + 1
    let end = start
    while (end < n && pairs[end].code !== 0) end++
    let next = end
    let entity: ParsedEntity | null = null
    let supported = true
    switch (type) {
      case 'LINE':
        entity = parseLine(pairs, start, end)
        break
      case 'CIRCLE':
        entity = parseCircle(pairs, start, end, false)
        break
      case 'ARC':
        entity = parseCircle(pairs, start, end, true)
        break
      case 'LWPOLYLINE':
        entity = parseLwPolyline(pairs, start, end)
        break
      case 'POLYLINE': {
        const parsed = parsePolyline(pairs, start, n)
        entity = parsed.entity
        next = parsed.next
        break
      }
      case 'ELLIPSE':
        entity = parseEllipseEnt(pairs, start, end)
        break
      case 'SPLINE':
        entity = parseSplineEnt(pairs, start, end)
        break
      case 'INSERT':
        entity = parseInsert(pairs, start, end)
        break
      case 'POINT':
      case 'VERTEX':
      case 'SEQEND':
        supported = false // silently ignore
        break
      default:
        supported = false
        bump(skipped.unsupported, type)
    }
    if (entity && !allFinite(entity)) {
      // A NaN coordinate would poison bounding boxes and rasterization downstream.
      bump(skipped.invalid, type)
    } else if (entity && flagOf(pairs, start, end, 60) === 1) {
      skipped.hidden++
    } else if (entity) {
      const list = paper && flagOf(pairs, start, end, 67) === 1 ? paper : out
      list.push(applyOcs(entity, pairs, start, end))
    } else if (supported) {
      bump(skipped.unreadable, type)
    }
    i = next
  }
  return i
}

/**
 * Handle a flipped extrusion direction (210/220/230 = 0,0,-1). Circles, arcs,
 * polylines and inserts store their geometry in the entity's own coordinate
 * system, which for this normal is the world mirrored in X. Lines and splines
 * are stored in world coordinates and are left alone; an ellipse keeps its
 * world-space centre and axis but runs the other way round.
 */
function applyOcs(entity: ParsedEntity, pairs: Pair[], start: number, end: number): ParsedEntity {
  let normalZ = 1
  for (let i = start; i < end; i++) if (pairs[i].code === 230) normalZ = parseFloat(pairs[i].value)
  if (normalZ >= 0) return entity
  switch (entity.type) {
    case 'LINE':
    case 'SPLINE':
      return entity
    case 'ELLIPSE':
      return { ...entity, start: -entity.end, end: -entity.start }
    case 'INSERT':
      // Mirror(R(rot) S(sx, sy) p + at) = R(-rot) S(-sx, sy) p + Mirror(at)
      return { ...entity, at: { x: -entity.at.x, y: entity.at.y }, rotation: -entity.rotation, sx: -entity.sx, colSpacing: -entity.colSpacing }
    default:
      return transformEntity(entity, { mirror: true }, CURVE_TOL)
  }
}

function grab(pairs: Pair[], start: number, end: number): Map<number, number> {
  const values = new Map<number, number>()
  for (let i = start; i < end; i++) {
    const value = parseFloat(pairs[i].value)
    if (!values.has(pairs[i].code)) values.set(pairs[i].code, value)
  }
  return values
}

function layerOf(pairs: Pair[], start: number, end: number): string {
  for (let i = start; i < end; i++) if (pairs[i].code === 8) return pairs[i].value
  return '0'
}

function parseLine(pairs: Pair[], from: number, to: number): Entity | null {
  const values = grab(pairs, from, to)
  if (!values.has(10) || !values.has(11)) return null
  return {
    type: 'LINE',
    layer: layerOf(pairs, from, to),
    a: { x: values.get(10)!, y: values.get(20) ?? 0 },
    b: { x: values.get(11)!, y: values.get(21) ?? 0 },
  }
}

function parseCircle(pairs: Pair[], from: number, to: number, isArc: boolean): Entity | null {
  const values = grab(pairs, from, to)
  const r = values.get(40)
  if (!values.has(10) || r === undefined || r <= 0) return null
  const center = { x: values.get(10)!, y: values.get(20) ?? 0 }
  const layer = layerOf(pairs, from, to)
  if (!isArc) return { type: 'CIRCLE', layer, center, r }
  const start = ((values.get(50) ?? 0) * Math.PI) / 180
  const end = ((values.get(51) ?? 360) * Math.PI) / 180
  return { type: 'ARC', layer, center, r, start, end }
}

function parseLwPolyline(pairs: Pair[], from: number, to: number): Entity | null {
  const verts: PolyVertex[] = []
  let closed = false
  for (let i = from; i < to; i++) {
    const pair = pairs[i]
    if (pair.code === 70) closed = (parseInt(pair.value, 10) & 1) === 1
    else if (pair.code === 10) verts.push({ x: parseFloat(pair.value), y: 0, bulge: 0 })
    else if (pair.code === 20 && verts.length) verts[verts.length - 1].y = parseFloat(pair.value)
    else if (pair.code === 42 && verts.length) verts[verts.length - 1].bulge = parseFloat(pair.value)
  }
  if (verts.length < 2) return null
  return { type: 'POLYLINE', layer: layerOf(pairs, from, to), closed, verts }
}

function parsePolyline(pairs: Pair[], from: number, n: number): { entity: Entity | null; next: number } {
  // Header pairs.
  let i = from
  let closed = false
  let is3dOrMesh = false
  let layer = '0'
  while (i < n && pairs[i].code !== 0) {
    const pair = pairs[i]
    if (pair.code === 8) layer = pair.value
    else if (pair.code === 70) {
      const flags = parseInt(pair.value, 10)
      closed = (flags & 1) === 1
      if (flags & (8 | 16 | 64)) is3dOrMesh = true
    }
    i++
  }
  const verts: PolyVertex[] = []
  while (i < n && pairs[i].code === 0 && pairs[i].value === 'VERTEX') {
    i++
    let x = 0
    let y = 0
    let bulge = 0
    let isControl = false
    while (i < n && pairs[i].code !== 0) {
      const pair = pairs[i]
      if (pair.code === 10) x = parseFloat(pair.value)
      else if (pair.code === 20) y = parseFloat(pair.value)
      else if (pair.code === 42) bulge = parseFloat(pair.value)
      // 16 = spline frame control point (not on the curve). Vertices flagged 8
      // are the fitted curve itself and are kept.
      else if (pair.code === 70 && parseInt(pair.value, 10) & 16) isControl = true
      i++
    }
    if (!isControl) verts.push({ x, y, bulge })
  }
  if (i < n && pairs[i].code === 0 && pairs[i].value === 'SEQEND') {
    i++
    while (i < n && pairs[i].code !== 0) i++
  }
  if (is3dOrMesh || verts.length < 2) return { entity: null, next: i }
  return { entity: { type: 'POLYLINE', layer, closed, verts }, next: i }
}

function parseEllipseEnt(pairs: Pair[], from: number, to: number): Entity | null {
  const values = grab(pairs, from, to)
  if (!values.has(10) || !values.has(11)) return null
  return {
    type: 'ELLIPSE',
    layer: layerOf(pairs, from, to),
    center: { x: values.get(10)!, y: values.get(20) ?? 0 },
    major: { x: values.get(11)!, y: values.get(21) ?? 0 },
    ratio: values.get(40) ?? 1,
    start: values.get(41) ?? 0,
    end: values.get(42) ?? Math.PI * 2,
  }
}

function parseSplineEnt(pairs: Pair[], from: number, to: number): Entity | null {
  const ctrl: Pt[] = []
  const knots: number[] = []
  const weights: number[] = []
  let degree = 3
  let closed = false
  for (let i = from; i < to; i++) {
    const pair = pairs[i]
    if (pair.code === 71) degree = parseInt(pair.value, 10)
    else if (pair.code === 70) closed = (parseInt(pair.value, 10) & 1) === 1
    else if (pair.code === 40) knots.push(parseFloat(pair.value))
    else if (pair.code === 41) weights.push(parseFloat(pair.value))
    else if (pair.code === 10) ctrl.push({ x: parseFloat(pair.value), y: 0 })
    else if (pair.code === 20 && ctrl.length) ctrl[ctrl.length - 1].y = parseFloat(pair.value)
  }
  if (ctrl.length < 2) return null
  return {
    type: 'SPLINE',
    layer: layerOf(pairs, from, to),
    degree,
    closed,
    ctrl,
    knots,
    weights: weights.length === ctrl.length ? weights : undefined,
  }
}

function parseInsert(pairs: Pair[], from: number, to: number): InsertEntity | null {
  const values = grab(pairs, from, to)
  let block = ''
  for (let i = from; i < to; i++) if (pairs[i].code === 2) block = pairs[i].value
  if (!block) return null
  return {
    type: 'INSERT',
    layer: layerOf(pairs, from, to),
    block,
    at: { x: values.get(10) ?? 0, y: values.get(20) ?? 0 },
    sx: values.get(41) ?? 1,
    sy: values.get(42) ?? 1,
    rotation: ((values.get(50) ?? 0) * Math.PI) / 180,
    cols: Math.max(1, Math.round(values.get(70) ?? 1)),
    rows: Math.max(1, Math.round(values.get(71) ?? 1)),
    colSpacing: values.get(44) ?? 0,
    rowSpacing: values.get(45) ?? 0,
  }
}

function expandInto(out: Entity[], list: ParsedEntity[], blocks: Map<string, Block>, depth: number, warnings: string[]): void {
  if (depth > 8) {
    warnings.push('INSERT nesting deeper than 8 levels — truncated')
    return
  }
  for (const entity of list) {
    if (entity.type !== 'INSERT') {
      out.push(entity)
      continue
    }
    const block = blocks.get(entity.block)
    if (!block) {
      if (!entity.block.startsWith('*')) warnings.push(`INSERT references missing block "${entity.block}"`)
      continue
    }
    // Expand the block once (recursively), then stamp per grid cell.
    const inner: Entity[] = []
    expandInto(inner, block.entities, blocks, depth + 1, warnings)
    const cos = Math.cos(entity.rotation)
    const sin = Math.sin(entity.rotation)
    for (let row = 0; row < entity.rows; row++) {
      for (let col = 0; col < entity.cols; col++) {
        // Column/row offsets apply in the insert's rotated frame.
        const offsetX = col * entity.colSpacing
        const offsetY = row * entity.rowSpacing
        const translation = { x: entity.at.x + offsetX * cos - offsetY * sin, y: entity.at.y + offsetX * sin + offsetY * cos }
        const conformal = Math.abs(Math.abs(entity.sx) - Math.abs(entity.sy)) < 1e-9 && entity.sx !== 0
        for (const child of inner) {
          let placed: Entity
          if (conformal) {
            const scale = Math.abs(entity.sx)
            const mirror = entity.sx < 0 !== entity.sy < 0
            const theta = entity.rotation + (entity.sy < 0 ? Math.PI : 0)
            placed = transformEntity(child, { pre: block.base, mirror, theta, scale, t: translation }, CURVE_TOL)
          } else {
            const map = (p: Pt): Pt => {
              const x = (p.x - block.base.x) * entity.sx
              const y = (p.y - block.base.y) * entity.sy
              return { x: translation.x + x * cos - y * sin, y: translation.y + x * sin + y * cos }
            }
            placed = transformEntityAffine(child, map, CURVE_TOL)
          }
          // Layer 0 inside a block means "the layer of whatever inserts me".
          if (placed.layer === '0') placed.layer = entity.layer
          out.push(placed)
        }
      }
    }
  }
}
