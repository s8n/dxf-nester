import type { Pt } from '../geom'
import { TAU } from '../geom'
import type { Entity, PolyVertex } from './types'
import { sampleEntityPoints, transformEntity } from './transform'

export interface PlacedGroup {
  entities: Entity[]
  /** Part-local origin subtracted before rotating (world coords of the part's bbox min). */
  origin: Pt
  theta: number
  mirror: boolean
  /** Final translation applied after rotation. */
  t: Pt
  /** Optional source-layer -> output-layer renames (e.g. one layer per part). */
  layerMap?: Record<string, string>
  /** Name of this group's block when WriteOptions.blocks is on (letters,
   * digits, $, -, _; unique in the file). Default: PART_<number>. */
  blockName?: string
}

export interface WriteOptions {
  /** Explode polylines and drop duplicate coincident segments, including the
   * shared stretch of partially overlapping lines (for common-line cutting). */
  mergeLines: boolean
  /** Coordinate tolerance used when matching coincident segments. */
  mergeTol: number
  curveTol: number
  /**
   * Write every group as a block of its own, placed by one INSERT, instead of
   * loose entities. A program that imports a block as one object then gives a
   * group per part. The blocks hold the geometry where it ends up, and the
   * inserts neither move, turn nor scale them, which asks the least of an
   * importer. Default false.
   */
  blocks?: boolean
  /** Name of the drawing unit, written as a comment. (R12 has no variable for
   * it: $INSUNITS came later, and a strict reader may refuse a file whose
   * header holds a variable its version does not know.) */
  units?: string
}

/** Which group an entity came from, kept through exploding and trimming, for
 * WriteOptions.blocks. */
const groupOf = new WeakMap<Entity, number>()

/** `made` belongs to the group `from` belongs to. */
function inGroupOf<T extends Entity>(made: T, from: Entity): T {
  const groupIndex = groupOf.get(from)
  if (groupIndex !== undefined) groupOf.set(made, groupIndex)
  return made
}

export function writeDxf(groups: PlacedGroup[], opts: WriteOptions): string {
  let entities: Entity[] = []
  groups.forEach((group, groupIndex) => {
    for (const entity of group.entities) {
      const placed = transformEntity(entity, { pre: group.origin, mirror: group.mirror, theta: group.theta, t: group.t }, opts.curveTol)
      const renamed = group.layerMap?.[placed.layer]
      if (renamed != null) placed.layer = renamed
      groupOf.set(placed, groupIndex)
      entities.push(placed)
    }
  })
  if (opts.mergeLines) entities = trimCollinear(mergeCoincident(explode(entities), opts.mergeTol), opts.mergeTol)

  const out: string[] = []
  const push = (code: number, value: string | number) => {
    out.push(String(code), typeof value === 'number' ? fmt(value) : value)
  }
  if (opts.units) push(999, `Drawing unit: ${opts.units}`)
  push(0, 'SECTION')
  push(2, 'HEADER')
  push(9, '$ACADVER')
  push(1, 'AC1009')
  push(0, 'ENDSEC')
  writeLayerTable(push, entities)
  if (opts.blocks) {
    // What is left of each group after merging, in group order. A group whose
    // lines were all cut as part of its neighbours has nothing to write.
    const members = groups.map((): Entity[] => [])
    for (const entity of entities) members[groupOf.get(entity) ?? 0]?.push(entity)
    const names = groups.map((group, groupIndex) => group.blockName ?? `PART_${groupIndex + 1}`)
    push(0, 'SECTION')
    push(2, 'BLOCKS')
    members.forEach((blockEntities, groupIndex) => {
      if (blockEntities.length === 0) return
      push(0, 'BLOCK')
      push(8, '0')
      push(2, names[groupIndex])
      push(70, 0)
      push(10, 0)
      push(20, 0)
      push(30, 0)
      push(3, names[groupIndex])
      for (const entity of blockEntities) writeEntity(push, entity, opts.curveTol)
      push(0, 'ENDBLK')
      push(8, '0')
    })
    push(0, 'ENDSEC')
    push(0, 'SECTION')
    push(2, 'ENTITIES')
    members.forEach((blockEntities, groupIndex) => {
      if (blockEntities.length === 0) return
      push(0, 'INSERT')
      push(8, blockEntities[0].layer)
      push(2, names[groupIndex])
      push(10, 0)
      push(20, 0)
      push(30, 0)
    })
    push(0, 'ENDSEC')
  } else {
    push(0, 'SECTION')
    push(2, 'ENTITIES')
    for (const entity of entities) writeEntity(push, entity, opts.curveTol)
    push(0, 'ENDSEC')
  }
  push(0, 'EOF')
  return out.join('\n') + '\n'
}

/** ACI colors cycled over layers: visually distinct, no white/black (7). */
const LAYER_COLORS = [1, 3, 5, 2, 4, 6, 30, 90, 210, 40, 130, 200, 11, 96, 176, 21]

/**
 * Emit a TABLES section declaring every layer the entities use, each with its
 * own color. Importers like LightBurn map DXF layers to their own layers, so
 * declared, color-coded layers make per-part selection and per-layer settings
 * straightforward.
 */
function writeLayerTable(push: (code: number, value: string | number) => void, entities: Entity[]): void {
  const layers: string[] = []
  const seen = new Set<string>()
  for (const entity of entities) {
    if (!seen.has(entity.layer)) {
      seen.add(entity.layer)
      layers.push(entity.layer)
    }
  }
  push(0, 'SECTION')
  push(2, 'TABLES')
  push(0, 'TABLE')
  push(2, 'LTYPE')
  push(70, 1)
  push(0, 'LTYPE')
  push(2, 'CONTINUOUS')
  push(70, 64)
  push(3, 'Solid line')
  push(72, 65)
  push(73, 0)
  push(40, 0)
  push(0, 'ENDTAB')
  push(0, 'TABLE')
  push(2, 'LAYER')
  push(70, layers.length)
  for (let i = 0; i < layers.length; i++) {
    push(0, 'LAYER')
    push(2, layers[i])
    push(70, 64)
    push(62, LAYER_COLORS[i % LAYER_COLORS.length])
    push(6, 'CONTINUOUS')
  }
  push(0, 'ENDTAB')
  push(0, 'ENDSEC')
}

function fmt(value: number): string {
  if (!Number.isFinite(value)) return '0'
  const text = value.toFixed(6)
  return text.includes('.') ? text.replace(/0+$/, '').replace(/\.$/, '') : text
}

function writeEntity(push: (code: number, value: string | number) => void, entity: Entity, curveTol: number): void {
  switch (entity.type) {
    case 'LINE':
      push(0, 'LINE')
      push(8, entity.layer)
      push(10, entity.a.x)
      push(20, entity.a.y)
      push(30, 0)
      push(11, entity.b.x)
      push(21, entity.b.y)
      push(31, 0)
      return
    case 'CIRCLE':
      push(0, 'CIRCLE')
      push(8, entity.layer)
      push(10, entity.center.x)
      push(20, entity.center.y)
      push(30, 0)
      push(40, entity.r)
      return
    case 'ARC':
      push(0, 'ARC')
      push(8, entity.layer)
      push(10, entity.center.x)
      push(20, entity.center.y)
      push(30, 0)
      push(40, entity.r)
      push(50, (entity.start * 180) / Math.PI)
      push(51, (entity.end * 180) / Math.PI)
      return
    case 'POLYLINE':
      push(0, 'POLYLINE')
      push(8, entity.layer)
      push(66, 1)
      push(70, entity.closed ? 1 : 0)
      for (const vertex of entity.verts) {
        push(0, 'VERTEX')
        push(8, entity.layer)
        push(10, vertex.x)
        push(20, vertex.y)
        push(30, 0)
        if (vertex.bulge) push(42, vertex.bulge)
      }
      push(0, 'SEQEND')
      return
    case 'ELLIPSE':
    case 'SPLINE': {
      // R12 has no ellipse/spline entity — emit a sampled polyline.
      const sampled = samplePolyline(entity, curveTol)
      if (sampled) writeEntity(push, sampled, curveTol)
      return
    }
  }
}

function samplePolyline(entity: Entity, tol: number): Entity | null {
  const { pts, closed } = sampleEntityPoints(entity, tol)
  if (pts.length < 2) return null
  return {
    type: 'POLYLINE',
    layer: entity.layer,
    closed,
    verts: pts.map((p) => ({ x: p.x, y: p.y, bulge: 0 })),
  }
}

/** Break polylines into individual LINE/ARC entities so duplicates can be dropped. */
function explode(entities: Entity[]): Entity[] {
  const out: Entity[] = []
  for (const entity of entities) {
    if (entity.type !== 'POLYLINE') {
      out.push(entity)
      continue
    }
    const n = entity.verts.length
    const segCount = entity.closed ? n : n - 1
    for (let i = 0; i < segCount; i++) {
      const vertex = entity.verts[i]
      const nextVertex = entity.verts[(i + 1) % n]
      if (vertex.bulge) {
        const arc = bulgeToArc(vertex, nextVertex, vertex.bulge)
        if (arc) {
          out.push(inGroupOf({ type: 'ARC', layer: entity.layer, ...arc }, entity))
          continue
        }
      }
      out.push(inGroupOf({ type: 'LINE', layer: entity.layer, a: { x: vertex.x, y: vertex.y }, b: { x: nextVertex.x, y: nextVertex.y } }, entity))
    }
  }
  return out
}

function bulgeToArc(p1: PolyVertex, p2: PolyVertex, bulge: number): { center: Pt; r: number; start: number; end: number } | null {
  const theta = 4 * Math.atan(bulge)
  const chord = Math.hypot(p2.x - p1.x, p2.y - p1.y)
  if (chord < 1e-12) return null
  const r = Math.abs(chord / (2 * Math.sin(theta / 2)))
  const centerOffset = Math.sqrt(Math.max(0, r * r - (chord * chord) / 4)) * (Math.abs(theta) > Math.PI ? -1 : 1)
  const nx = -(p2.y - p1.y) / chord
  const ny = (p2.x - p1.x) / chord
  const side = bulge > 0 ? 1 : -1
  const centerX = (p1.x + p2.x) / 2 + nx * centerOffset * side
  const centerY = (p1.y + p2.y) / 2 + ny * centerOffset * side
  let a0 = Math.atan2(p1.y - centerY, p1.x - centerX)
  let a1 = Math.atan2(p2.y - centerY, p2.x - centerX)
  // DXF arcs are CCW from start to end; a CW bulge swaps endpoints.
  if (bulge < 0) [a0, a1] = [a1, a0]
  return { center: { x: centerX, y: centerY }, r, start: norm(a0), end: norm(a1) }
}

function norm(a: number): number {
  a %= TAU
  if (a < 0) a += TAU
  return a
}

/**
 * Drop exact repeats: zero-length lines, and arcs / circles that coincide with
 * an earlier one within `tol` (centre, radius and, for arcs, both ends — the
 * ends compared as distance along the arc, so a long-radius arc is held to the
 * same tolerance as a small one). Overlapping lines are left to trimCollinear.
 */
function mergeCoincident(entities: Entity[], tol: number): Entity[] {
  type Round = Extract<Entity, { type: 'ARC' | 'CIRCLE' }>
  // Kept arcs and circles in a grid of tol-sized cells by centre; a lookup
  // checks the neighbouring cells so a cell boundary cannot hide a match.
  const cells = new Map<string, Round[]>()
  const angleGap = (p: number, q: number): number => {
    const diff = Math.abs(norm(p) - norm(q))
    return Math.min(diff, TAU - diff)
  }
  const same = (p: Round, q: Round): boolean => {
    if (p.type !== q.type) return false
    if (Math.hypot(p.center.x - q.center.x, p.center.y - q.center.y) > tol || Math.abs(p.r - q.r) > tol) return false
    if (p.type === 'CIRCLE' || q.type === 'CIRCLE') return true
    return angleGap(p.start, q.start) * p.r <= tol && angleGap(p.end, q.end) * p.r <= tol
  }
  const out: Entity[] = []
  for (const entity of entities) {
    if (entity.type === 'LINE') {
      if (Math.hypot(entity.b.x - entity.a.x, entity.b.y - entity.a.y) <= 1e-9) continue
    } else if (entity.type === 'ARC' || entity.type === 'CIRCLE') {
      const cellX = Math.floor(entity.center.x / tol)
      const cellY = Math.floor(entity.center.y / tol)
      let dup = false
      for (let dx = -1; dx <= 1 && !dup; dx++) {
        for (let dy = -1; dy <= 1 && !dup; dy++) {
          dup = (cells.get(`${cellX + dx},${cellY + dy}`) ?? []).some((kept) => same(kept, entity))
        }
      }
      if (dup) continue
      const key = `${cellX},${cellY}`
      const cell = cells.get(key)
      if (cell) cell.push(entity)
      else cells.set(key, [entity])
    }
    out.push(entity)
  }
  return out
}

/** Two lines count as parallel within this angle (radians): 1e-6 strays a
 * thousandth of a unit over a 1000-unit edge, well inside any merge tolerance. */
const ANGLE_TOL = 1e-6

/**
 * Cut every stretch of path only once: where a LINE runs along an earlier LINE
 * (collinear within `tol`), the overlapping stretch is removed from the later
 * one. Earlier lines stay whole, so a part keeps its full outline on its own
 * layer and its neighbour contributes only what is not already there — e.g. a
 * 30-unit edge resting against a 50-unit edge disappears, and the reverse
 * leaves a 20-unit remainder. Lines that merely meet end to end are untouched.
 */
function trimCollinear(entities: Entity[], tol: number): Entity[] {
  type Line = Extract<Entity, { type: 'LINE' }>
  interface Rec {
    index: number
    entity: Line
    angle: number
    /** Offset of the line from the origin and its extent along the group direction. */
    rho: number
    t0: number
    t1: number
  }
  const recs: Rec[] = []
  entities.forEach((entity, index) => {
    if (entity.type !== 'LINE') return
    let angle = Math.atan2(entity.b.y - entity.a.y, entity.b.x - entity.a.x)
    if (angle < 0) angle += Math.PI
    if (angle >= Math.PI - ANGLE_TOL / 2) angle -= Math.PI // keep near-horizontal lines together
    recs.push({ index, entity, angle, rho: 0, t0: 0, t1: 0 })
  })
  // Replacement pieces per entity index; absent = keep as is.
  const pieces = new Map<number, Line[]>()

  recs.sort((p, q) => p.angle - q.angle)
  for (let groupStart = 0; groupStart < recs.length; ) {
    let groupEnd = groupStart + 1
    while (groupEnd < recs.length && recs[groupEnd].angle - recs[groupStart].angle <= ANGLE_TOL) groupEnd++
    const group = recs.slice(groupStart, groupEnd)
    groupStart = groupEnd
    if (group.length < 2) continue
    const dx = Math.cos(group[0].angle)
    const dy = Math.sin(group[0].angle)
    for (const rec of group) {
      const alongA = rec.entity.a.x * dx + rec.entity.a.y * dy
      const alongB = rec.entity.b.x * dx + rec.entity.b.y * dy
      rec.t0 = Math.min(alongA, alongB)
      rec.t1 = Math.max(alongA, alongB)
      rec.rho = ((rec.entity.a.y + rec.entity.b.y) * dx - (rec.entity.a.x + rec.entity.b.x) * dy) / 2
    }
    group.sort((p, q) => p.rho - q.rho)
    for (let lineStart = 0; lineStart < group.length; ) {
      let lineEnd = lineStart + 1
      while (lineEnd < group.length && group[lineEnd].rho - group[lineStart].rho <= tol) lineEnd++
      const line = group.slice(lineStart, lineEnd).sort((p, q) => p.index - q.index)
      lineStart = lineEnd
      // Intervals already cut along this line, kept sorted and disjoint.
      let covered: [number, number][] = []
      for (const rec of line) {
        let rest: [number, number][] = [[rec.t0, rec.t1]]
        for (const [coveredStart, coveredEnd] of covered) {
          const next: [number, number][] = []
          for (const [restStart, restEnd] of rest) {
            if (Math.min(restEnd, coveredEnd) - Math.max(restStart, coveredStart) <= tol) next.push([restStart, restEnd])
            else {
              if (coveredStart - restStart > tol) next.push([restStart, coveredStart])
              if (restEnd - coveredEnd > tol) next.push([coveredEnd, restEnd])
            }
          }
          rest = next
        }
        if (rest.length !== 1 || rest[0][0] !== rec.t0 || rest[0][1] !== rec.t1) {
          // Map the remaining stretches back onto the line's own endpoints.
          const { a, b } = rec.entity
          const alongA = a.x * dx + a.y * dy
          const alongB = b.x * dx + b.y * dy
          const at = (t: number): Pt => {
            if (t === alongA) return { x: a.x, y: a.y }
            if (t === alongB) return { x: b.x, y: b.y }
            const fraction = (t - alongA) / (alongB - alongA)
            return { x: a.x + (b.x - a.x) * fraction, y: a.y + (b.y - a.y) * fraction }
          }
          const [from, to] = alongA <= alongB ? [0, 1] : [1, 0]
          pieces.set(
            rec.index,
            rest.map((stretch) => inGroupOf<Line>({ type: 'LINE', layer: rec.entity.layer, a: at(stretch[from]), b: at(stretch[to]) }, rec.entity))
          )
        }
        covered = [...covered, ...rest].sort((p, q) => p[0] - q[0])
      }
    }
  }
  if (pieces.size === 0) return entities
  return entities.flatMap((entity, index) => pieces.get(index) ?? [entity])
}
