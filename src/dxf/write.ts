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
}

export interface WriteOptions {
  /** Explode polylines and drop duplicate coincident segments, including the
   * shared stretch of partially overlapping lines (for common-line cutting). */
  mergeLines: boolean
  /** Coordinate tolerance used when matching coincident segments. */
  mergeTol: number
  curveTol: number
}

export function writeDxf(groups: PlacedGroup[], opts: WriteOptions): string {
  let entities: Entity[] = []
  for (const g of groups) {
    for (const e of g.entities) {
      const t = transformEntity(e, { pre: g.origin, mirror: g.mirror, theta: g.theta, t: g.t }, opts.curveTol)
      const renamed = g.layerMap?.[t.layer]
      if (renamed != null) t.layer = renamed
      entities.push(t)
    }
  }
  if (opts.mergeLines) entities = trimCollinear(mergeCoincident(explode(entities), opts.mergeTol), opts.mergeTol)

  const out: string[] = []
  const push = (code: number, value: string | number) => {
    out.push(String(code), typeof value === 'number' ? fmt(value) : value)
  }
  push(0, 'SECTION')
  push(2, 'HEADER')
  push(9, '$ACADVER')
  push(1, 'AC1009')
  push(0, 'ENDSEC')
  writeLayerTable(push, entities)
  push(0, 'SECTION')
  push(2, 'ENTITIES')
  for (const e of entities) writeEntity(push, e, opts.curveTol)
  push(0, 'ENDSEC')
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
function writeLayerTable(push: (c: number, v: string | number) => void, entities: Entity[]): void {
  const layers: string[] = []
  const seen = new Set<string>()
  for (const e of entities) {
    if (!seen.has(e.layer)) {
      seen.add(e.layer)
      layers.push(e.layer)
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

function fmt(v: number): string {
  if (!Number.isFinite(v)) return '0'
  const s = v.toFixed(6)
  return s.includes('.') ? s.replace(/0+$/, '').replace(/\.$/, '') : s
}

function writeEntity(push: (c: number, v: string | number) => void, e: Entity, curveTol: number): void {
  switch (e.type) {
    case 'LINE':
      push(0, 'LINE')
      push(8, e.layer)
      push(10, e.a.x)
      push(20, e.a.y)
      push(30, 0)
      push(11, e.b.x)
      push(21, e.b.y)
      push(31, 0)
      return
    case 'CIRCLE':
      push(0, 'CIRCLE')
      push(8, e.layer)
      push(10, e.center.x)
      push(20, e.center.y)
      push(30, 0)
      push(40, e.r)
      return
    case 'ARC':
      push(0, 'ARC')
      push(8, e.layer)
      push(10, e.center.x)
      push(20, e.center.y)
      push(30, 0)
      push(40, e.r)
      push(50, (e.start * 180) / Math.PI)
      push(51, (e.end * 180) / Math.PI)
      return
    case 'POLYLINE':
      push(0, 'POLYLINE')
      push(8, e.layer)
      push(66, 1)
      push(70, e.closed ? 1 : 0)
      for (const v of e.verts) {
        push(0, 'VERTEX')
        push(8, e.layer)
        push(10, v.x)
        push(20, v.y)
        push(30, 0)
        if (v.bulge) push(42, v.bulge)
      }
      push(0, 'SEQEND')
      return
    case 'ELLIPSE':
    case 'SPLINE': {
      // R12 has no ellipse/spline entity — emit a sampled polyline.
      const sampled = samplePolyline(e, curveTol)
      if (sampled) writeEntity(push, sampled, curveTol)
      return
    }
  }
}

function samplePolyline(e: Entity, tol: number): Entity | null {
  const { pts, closed } = sampleEntityPoints(e, tol)
  if (pts.length < 2) return null
  return {
    type: 'POLYLINE',
    layer: e.layer,
    closed,
    verts: pts.map((p) => ({ x: p.x, y: p.y, bulge: 0 })),
  }
}

/** Break polylines into individual LINE/ARC entities so duplicates can be dropped. */
function explode(entities: Entity[]): Entity[] {
  const out: Entity[] = []
  for (const e of entities) {
    if (e.type !== 'POLYLINE') {
      out.push(e)
      continue
    }
    const n = e.verts.length
    const segCount = e.closed ? n : n - 1
    for (let i = 0; i < segCount; i++) {
      const v = e.verts[i]
      const w = e.verts[(i + 1) % n]
      if (v.bulge) {
        const arc = bulgeToArc(v, w, v.bulge)
        if (arc) {
          out.push({ type: 'ARC', layer: e.layer, ...arc })
          continue
        }
      }
      out.push({ type: 'LINE', layer: e.layer, a: { x: v.x, y: v.y }, b: { x: w.x, y: w.y } })
    }
  }
  return out
}

function bulgeToArc(p1: PolyVertex, p2: PolyVertex, bulge: number): { center: Pt; r: number; start: number; end: number } | null {
  const theta = 4 * Math.atan(bulge)
  const chord = Math.hypot(p2.x - p1.x, p2.y - p1.y)
  if (chord < 1e-12) return null
  const r = Math.abs(chord / (2 * Math.sin(theta / 2)))
  const d = Math.sqrt(Math.max(0, r * r - (chord * chord) / 4)) * (Math.abs(theta) > Math.PI ? -1 : 1)
  const nx = -(p2.y - p1.y) / chord
  const ny = (p2.x - p1.x) / chord
  const s = bulge > 0 ? 1 : -1
  const cx = (p1.x + p2.x) / 2 + nx * d * s
  const cy = (p1.y + p2.y) / 2 + ny * d * s
  let a0 = Math.atan2(p1.y - cy, p1.x - cx)
  let a1 = Math.atan2(p2.y - cy, p2.x - cx)
  // DXF arcs are CCW from start to end; a CW bulge swaps endpoints.
  if (bulge < 0) [a0, a1] = [a1, a0]
  return { center: { x: cx, y: cy }, r, start: norm(a0), end: norm(a1) }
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
    const d = Math.abs(norm(p) - norm(q))
    return Math.min(d, TAU - d)
  }
  const same = (p: Round, q: Round): boolean => {
    if (p.type !== q.type) return false
    if (Math.hypot(p.center.x - q.center.x, p.center.y - q.center.y) > tol || Math.abs(p.r - q.r) > tol) return false
    if (p.type === 'CIRCLE' || q.type === 'CIRCLE') return true
    return angleGap(p.start, q.start) * p.r <= tol && angleGap(p.end, q.end) * p.r <= tol
  }
  const out: Entity[] = []
  for (const e of entities) {
    if (e.type === 'LINE') {
      if (Math.hypot(e.b.x - e.a.x, e.b.y - e.a.y) <= 1e-9) continue
    } else if (e.type === 'ARC' || e.type === 'CIRCLE') {
      const cx = Math.floor(e.center.x / tol)
      const cy = Math.floor(e.center.y / tol)
      let dup = false
      for (let dx = -1; dx <= 1 && !dup; dx++) {
        for (let dy = -1; dy <= 1 && !dup; dy++) {
          dup = (cells.get(`${cx + dx},${cy + dy}`) ?? []).some((k) => same(k, e))
        }
      }
      if (dup) continue
      const key = `${cx},${cy}`
      const cell = cells.get(key)
      if (cell) cell.push(e)
      else cells.set(key, [e])
    }
    out.push(e)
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
    idx: number
    e: Line
    angle: number
    /** Offset of the line from the origin and its extent along the group direction. */
    rho: number
    t0: number
    t1: number
  }
  const recs: Rec[] = []
  entities.forEach((e, idx) => {
    if (e.type !== 'LINE') return
    let angle = Math.atan2(e.b.y - e.a.y, e.b.x - e.a.x)
    if (angle < 0) angle += Math.PI
    if (angle >= Math.PI - ANGLE_TOL / 2) angle -= Math.PI // keep near-horizontal lines together
    recs.push({ idx, e, angle, rho: 0, t0: 0, t1: 0 })
  })
  // Replacement pieces per entity index; absent = keep as is.
  const pieces = new Map<number, Line[]>()

  recs.sort((p, q) => p.angle - q.angle)
  for (let g0 = 0; g0 < recs.length; ) {
    let g1 = g0 + 1
    while (g1 < recs.length && recs[g1].angle - recs[g0].angle <= ANGLE_TOL) g1++
    const group = recs.slice(g0, g1)
    g0 = g1
    if (group.length < 2) continue
    const dx = Math.cos(group[0].angle)
    const dy = Math.sin(group[0].angle)
    for (const r of group) {
      const ta = r.e.a.x * dx + r.e.a.y * dy
      const tb = r.e.b.x * dx + r.e.b.y * dy
      r.t0 = Math.min(ta, tb)
      r.t1 = Math.max(ta, tb)
      r.rho = ((r.e.a.y + r.e.b.y) * dx - (r.e.a.x + r.e.b.x) * dy) / 2
    }
    group.sort((p, q) => p.rho - q.rho)
    for (let l0 = 0; l0 < group.length; ) {
      let l1 = l0 + 1
      while (l1 < group.length && group[l1].rho - group[l0].rho <= tol) l1++
      const line = group.slice(l0, l1).sort((p, q) => p.idx - q.idx)
      l0 = l1
      // Intervals already cut along this line, kept sorted and disjoint.
      let covered: [number, number][] = []
      for (const r of line) {
        let rest: [number, number][] = [[r.t0, r.t1]]
        for (const [c0, c1] of covered) {
          const next: [number, number][] = []
          for (const [s0, s1] of rest) {
            if (Math.min(s1, c1) - Math.max(s0, c0) <= tol) next.push([s0, s1])
            else {
              if (c0 - s0 > tol) next.push([s0, c0])
              if (s1 - c1 > tol) next.push([c1, s1])
            }
          }
          rest = next
        }
        if (rest.length !== 1 || rest[0][0] !== r.t0 || rest[0][1] !== r.t1) {
          // Map the remaining stretches back onto the line's own endpoints.
          const { a, b } = r.e
          const ta = a.x * dx + a.y * dy
          const tb = b.x * dx + b.y * dy
          const at = (t: number): Pt => {
            if (t === ta) return { x: a.x, y: a.y }
            if (t === tb) return { x: b.x, y: b.y }
            const k = (t - ta) / (tb - ta)
            return { x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k }
          }
          const [from, to] = ta <= tb ? [0, 1] : [1, 0]
          pieces.set(
            r.idx,
            rest.map((s) => ({ type: 'LINE', layer: r.e.layer, a: at(s[from]), b: at(s[to]) }))
          )
        }
        covered = [...covered, ...rest].sort((p, q) => p[0] - q[0])
      }
    }
  }
  if (pieces.size === 0) return entities
  return entities.flatMap((e, idx) => pieces.get(idx) ?? [e])
}
