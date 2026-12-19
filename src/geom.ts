// Basic 2D geometry helpers + curve sampling used by the parser, nester and renderer.

export interface Pt {
  x: number
  y: number
}

export const TAU = Math.PI * 2

export function dist(a: Pt, b: Pt): number {
  return Math.hypot(a.x - b.x, a.y - b.y)
}

/** Signed area (positive = CCW). */
export function polygonArea(pts: Pt[]): number {
  let sum = 0
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    sum += pts[j].x * pts[i].y - pts[i].x * pts[j].y
  }
  return sum / 2
}

export interface BBox {
  minX: number
  minY: number
  maxX: number
  maxY: number
}

export function bboxOf(pts: Pt[], into?: BBox): BBox {
  const box = into ?? { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity }
  for (const p of pts) {
    if (p.x < box.minX) box.minX = p.x
    if (p.y < box.minY) box.minY = p.y
    if (p.x > box.maxX) box.maxX = p.x
    if (p.y > box.maxY) box.maxY = p.y
  }
  return box
}

export function emptyBBox(): BBox {
  return { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity }
}

/** Even-odd ray-cast point-in-polygon test. */
export function pointInPolygon(p: Pt, poly: Pt[]): boolean {
  let inside = false
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i]
    const b = poly[j]
    if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) {
      inside = !inside
    }
  }
  return inside
}

function arcSegments(r: number, sweep: number, tol: number): number {
  // Max angular step so the sagitta stays under `tol`.
  const clamped = Math.min(Math.max(tol, 1e-6), Math.max(r, 1e-6))
  const maxStep = 2 * Math.acos(Math.max(-1, Math.min(1, 1 - clamped / Math.max(r, 1e-9))))
  return Math.max(2, Math.ceil(Math.abs(sweep) / Math.max(maxStep, 0.02)))
}

/**
 * Sample a CCW arc from angle a0 to a1 (radians). A full circle is a0=0, a1=TAU.
 * Includes both endpoints.
 */
export function sampleArc(center: Pt, r: number, a0: number, a1: number, tol: number): Pt[] {
  let sweep = a1 - a0
  while (sweep <= 1e-9) sweep += TAU
  const n = arcSegments(r, sweep, tol)
  const pts: Pt[] = []
  for (let i = 0; i <= n; i++) {
    const angle = a0 + (sweep * i) / n
    pts.push({ x: center.x + r * Math.cos(angle), y: center.y + r * Math.sin(angle) })
  }
  return pts
}

/**
 * Sample a polyline segment with bulge (bulge = tan(sweep/4), sign = CCW positive).
 * Returns points from p1 to p2 inclusive.
 */
export function sampleBulge(p1: Pt, p2: Pt, bulge: number, tol: number): Pt[] {
  if (!bulge || Math.abs(bulge) < 1e-12) return [p1, p2]
  const theta = 4 * Math.atan(bulge) // signed sweep
  const chord = dist(p1, p2)
  if (chord < 1e-12) return [p1, p2]
  const r = Math.abs(chord / (2 * Math.sin(theta / 2)))
  // Center sits on the chord's perpendicular bisector.
  const midX = (p1.x + p2.x) / 2
  const midY = (p1.y + p2.y) / 2
  const centerOffset = Math.sqrt(Math.max(0, r * r - (chord * chord) / 4)) * (Math.abs(theta) > Math.PI ? -1 : 1)
  // Left normal of p1->p2; for CCW (bulge>0) center is left of the chord.
  const nx = -(p2.y - p1.y) / chord
  const ny = (p2.x - p1.x) / chord
  const side = bulge > 0 ? 1 : -1
  const centerX = midX + nx * centerOffset * side
  const centerY = midY + ny * centerOffset * side
  const a0 = Math.atan2(p1.y - centerY, p1.x - centerX)
  const n = arcSegments(r, theta, tol)
  const pts: Pt[] = [p1]
  for (let i = 1; i < n; i++) {
    const angle = a0 + (theta * i) / n
    pts.push({ x: centerX + r * Math.cos(angle), y: centerY + r * Math.sin(angle) })
  }
  pts.push(p2)
  return pts
}

/**
 * Sample an ellipse given by center, major-axis endpoint vector, minor/major ratio
 * and start/end parameters (radians, CCW). Full ellipse: t0=0, t1=TAU.
 */
export function sampleEllipse(center: Pt, major: Pt, ratio: number, t0: number, t1: number, tol: number): Pt[] {
  const rx = Math.hypot(major.x, major.y)
  const minor = { x: -major.y * ratio, y: major.x * ratio }
  let sweep = t1 - t0
  while (sweep <= 1e-9) sweep += TAU
  const n = arcSegments(Math.max(rx, rx * ratio), sweep, tol)
  const pts: Pt[] = []
  for (let i = 0; i <= n; i++) {
    const t = t0 + (sweep * i) / n
    const cosT = Math.cos(t)
    const sinT = Math.sin(t)
    pts.push({ x: center.x + major.x * cosT + minor.x * sinT, y: center.y + major.y * cosT + minor.y * sinT })
  }
  return pts
}

/** NURBS evaluation via de Boor on homogeneous coordinates. */
export function sampleSpline(
  ctrl: Pt[],
  degree: number,
  knots: number[] | undefined,
  weights: number[] | undefined,
  samples: number,
): Pt[] {
  if (ctrl.length < 2) return ctrl.slice()
  const k = Math.max(1, Math.min(degree || 3, ctrl.length - 1))
  let knotVector = knots && knots.length === ctrl.length + k + 1 ? knots.slice() : null
  if (!knotVector) {
    // Fallback: clamped uniform knot vector.
    knotVector = []
    for (let i = 0; i <= k; i++) knotVector.push(0)
    const inner = ctrl.length - k - 1
    for (let i = 1; i <= inner; i++) knotVector.push(i / (inner + 1))
    for (let i = 0; i <= k; i++) knotVector.push(1)
  }
  const pointWeights = weights && weights.length === ctrl.length ? weights : ctrl.map(() => 1)
  const t0 = knotVector[k]
  const t1 = knotVector[knotVector.length - 1 - k]
  if (!(t1 > t0)) return ctrl.slice()

  const out: Pt[] = []
  const px = new Float64Array(k + 1)
  const py = new Float64Array(k + 1)
  const pw = new Float64Array(k + 1)
  for (let sample = 0; sample <= samples; sample++) {
    const t = sample === samples ? t1 : t0 + ((t1 - t0) * sample) / samples
    // Find knot span `span` with knotVector[span] <= t < knotVector[span+1].
    let span = k
    let hi = knotVector.length - k - 2
    while (span < hi && t >= knotVector[span + 1]) span++
    for (let j = 0; j <= k; j++) {
      const controlIndex = span - k + j
      const controlWeight = pointWeights[controlIndex]
      px[j] = ctrl[controlIndex].x * controlWeight
      py[j] = ctrl[controlIndex].y * controlWeight
      pw[j] = controlWeight
    }
    for (let r = 1; r <= k; r++) {
      for (let j = k; j >= r; j--) {
        const i = span - k + j
        const den = knotVector[i + k - r + 1] - knotVector[i]
        const alpha = den > 1e-12 ? (t - knotVector[i]) / den : 0
        px[j] = (1 - alpha) * px[j - 1] + alpha * px[j]
        py[j] = (1 - alpha) * py[j - 1] + alpha * py[j]
        pw[j] = (1 - alpha) * pw[j - 1] + alpha * pw[j]
      }
    }
    const weight = pw[k] || 1
    out.push({ x: px[k] / weight, y: py[k] / weight })
  }
  return out
}
