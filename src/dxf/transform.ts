import { sampleArc, sampleBulge, sampleEllipse, sampleSpline, TAU } from '../geom'
import type { Pt } from '../geom'
import type { Entity, PolyVertex } from './types'

/**
 * Conformal transform applied to an entity, in this order:
 *   q = R(theta) * ( scale * Mirror(p - pre) ) + t
 * Mirror flips x (x -> -x). Entities that cannot be transformed natively
 * (ellipse under mirror) are converted to a sampled POLYLINE.
 */
export interface TransformSpec {
  pre?: Pt
  mirror?: boolean
  theta?: number
  scale?: number
  t?: Pt
}

export function xfPt(p: Pt, spec: TransformSpec): Pt {
  const pre = spec.pre ?? { x: 0, y: 0 }
  const scale = spec.scale ?? 1
  let x = (p.x - pre.x) * scale
  let y = (p.y - pre.y) * scale
  if (spec.mirror) x = -x
  const theta = spec.theta ?? 0
  if (theta) {
    const cos = Math.cos(theta)
    const sin = Math.sin(theta)
    const rotatedX = x * cos - y * sin
    y = x * sin + y * cos
    x = rotatedX
  }
  const offset = spec.t ?? { x: 0, y: 0 }
  return { x: x + offset.x, y: y + offset.y }
}

function norm(a: number): number {
  a %= TAU
  if (a < 0) a += TAU
  return a
}

export function transformEntity(entity: Entity, spec: TransformSpec, curveTol: number): Entity {
  const scale = spec.scale ?? 1
  const theta = spec.theta ?? 0
  const mirror = !!spec.mirror
  switch (entity.type) {
    case 'LINE':
      return { type: 'LINE', layer: entity.layer, a: xfPt(entity.a, spec), b: xfPt(entity.b, spec) }
    case 'CIRCLE':
      return { type: 'CIRCLE', layer: entity.layer, center: xfPt(entity.center, spec), r: entity.r * scale }
    case 'ARC': {
      const center = xfPt(entity.center, spec)
      // Mirroring maps angle a -> PI - a and reverses direction, so swap ends.
      const start = mirror ? norm(theta + Math.PI - entity.end) : norm(entity.start + theta)
      const end = mirror ? norm(theta + Math.PI - entity.start) : norm(entity.end + theta)
      return { type: 'ARC', layer: entity.layer, center, r: entity.r * scale, start, end }
    }
    case 'POLYLINE': {
      const verts: PolyVertex[] = entity.verts.map((v) => {
        const moved = xfPt(v, spec)
        return { x: moved.x, y: moved.y, bulge: mirror ? -v.bulge : v.bulge }
      })
      return { type: 'POLYLINE', layer: entity.layer, closed: entity.closed, verts }
    }
    case 'ELLIPSE': {
      if (mirror) {
        const pts = sampleEllipse(entity.center, entity.major, entity.ratio, entity.start, entity.end, curveTol).map((p) => xfPt(p, spec))
        const closed = Math.abs(norm(entity.end - entity.start)) < 1e-9 || Math.abs(entity.end - entity.start - TAU) < 1e-6
        return {
          type: 'POLYLINE',
          layer: entity.layer,
          closed,
          verts: pts.map((p) => ({ x: p.x, y: p.y, bulge: 0 })),
        }
      }
      const cos = Math.cos(theta)
      const sin = Math.sin(theta)
      const major = { x: (entity.major.x * cos - entity.major.y * sin) * scale, y: (entity.major.x * sin + entity.major.y * cos) * scale }
      return { type: 'ELLIPSE', layer: entity.layer, center: xfPt(entity.center, spec), major, ratio: entity.ratio, start: entity.start, end: entity.end }
    }
    case 'SPLINE': {
      // B-splines are affine-invariant: transforming control points is exact.
      return {
        type: 'SPLINE',
        layer: entity.layer,
        degree: entity.degree,
        closed: entity.closed,
        ctrl: entity.ctrl.map((p) => xfPt(p, spec)),
        knots: entity.knots.slice(),
        weights: entity.weights?.slice(),
      }
    }
  }
}

/** Arbitrary affine map (used for non-uniform INSERT scales): samples curves first. */
export function transformEntityAffine(entity: Entity, map: (p: Pt) => Pt, curveTol: number): Entity {
  if (entity.type === 'LINE') return { type: 'LINE', layer: entity.layer, a: map(entity.a), b: map(entity.b) }
  if (entity.type === 'SPLINE') {
    return { ...entity, ctrl: entity.ctrl.map(map), knots: entity.knots.slice(), weights: entity.weights?.slice() }
  }
  const sampled = sampleEntityPoints(entity, curveTol)
  return {
    type: 'POLYLINE',
    layer: entity.layer,
    closed: sampled.closed,
    verts: sampled.pts.map((p) => {
      const mapped = map(p)
      return { x: mapped.x, y: mapped.y, bulge: 0 }
    }),
  }
}

export function sampleEntityPoints(entity: Entity, tol: number): { pts: Pt[]; closed: boolean } {
  switch (entity.type) {
    case 'LINE':
      return { pts: [entity.a, entity.b], closed: false }
    case 'CIRCLE':
      return { pts: dedupeClosed(sampleArc(entity.center, entity.r, 0, TAU, tol)), closed: true }
    case 'ARC':
      return { pts: sampleArc(entity.center, entity.r, entity.start, entity.end, tol), closed: false }
    case 'POLYLINE': {
      const pts: Pt[] = []
      const n = entity.verts.length
      if (n === 0) return { pts, closed: false }
      const segCount = entity.closed ? n : n - 1
      pts.push({ x: entity.verts[0].x, y: entity.verts[0].y })
      for (let i = 0; i < segCount; i++) {
        const vertex = entity.verts[i]
        const nextVertex = entity.verts[(i + 1) % n]
        const seg = sampleBulge({ x: vertex.x, y: vertex.y }, { x: nextVertex.x, y: nextVertex.y }, vertex.bulge, tol)
        for (let j = 1; j < seg.length; j++) pts.push(seg[j])
      }
      if (entity.closed && pts.length > 1) pts.pop() // drop duplicated first point
      return { pts, closed: entity.closed }
    }
    case 'ELLIPSE': {
      const sweep = Math.abs(entity.end - entity.start)
      const closed = sweep < 1e-9 || Math.abs(sweep - TAU) < 1e-6
      const pts = sampleEllipse(entity.center, entity.major, entity.ratio, entity.start, closed ? entity.start + TAU : entity.end, tol)
      return { pts: closed ? dedupeClosed(pts) : pts, closed }
    }
    case 'SPLINE': {
      let pts = sampleSplineWithin(entity, tol)
      let closed = entity.closed
      if (!closed && pts.length > 2) {
        const a = pts[0]
        const b = pts[pts.length - 1]
        closed = Math.hypot(a.x - b.x, a.y - b.y) < 1e-6
      }
      if (closed) pts = dedupeClosed(pts)
      return { pts, closed }
    }
  }
}

/** Most points a spline is sampled at, whatever the tolerance. */
const MAX_SPLINE_SAMPLES = 8192

/**
 * A spline as points whose chords stay within `tol` of the curve: eight per
 * control point (24 at least), doubled until every point halfway between two
 * samples lies within `tol` of their chord.
 */
function sampleSplineWithin(entity: Extract<Entity, { type: 'SPLINE' }>, tol: number): Pt[] {
  const sample = (n: number): Pt[] => sampleSpline(entity.ctrl, entity.degree, entity.knots, entity.weights, n)
  let n = Math.max(24, entity.ctrl.length * 8)
  let pts = sample(n)
  while (n * 2 <= MAX_SPLINE_SAMPLES) {
    const finer = sample(n * 2)
    // (A spline with an unusable knot vector comes back as its control points.)
    if (finer.length !== 2 * pts.length - 1) break
    const within = pts.every((a, i) => i + 1 === pts.length || chordDistance(finer[2 * i + 1], a, pts[i + 1]) <= tol)
    if (within) break
    n *= 2
    pts = finer
  }
  return pts
}

/** Distance from p to the segment ab. */
function chordDistance(p: Pt, a: Pt, b: Pt): number {
  const dx = b.x - a.x
  const dy = b.y - a.y
  const lengthSq = dx * dx + dy * dy
  const along = lengthSq > 0 ? Math.min(1, Math.max(0, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lengthSq)) : 0
  return Math.hypot(p.x - a.x - along * dx, p.y - a.y - along * dy)
}

function dedupeClosed(pts: Pt[]): Pt[] {
  if (pts.length > 1) {
    const a = pts[0]
    const b = pts[pts.length - 1]
    if (Math.hypot(a.x - b.x, a.y - b.y) < 1e-9) return pts.slice(0, -1)
  }
  return pts
}
