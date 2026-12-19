import type { Entity } from './dxf/types'

const line = (x1: number, y1: number, x2: number, y2: number, layer = '0'): Entity => ({
  type: 'LINE',
  layer,
  a: { x: x1, y: y1 },
  b: { x: x2, y: y2 },
})

const circle = (x: number, y: number, r: number, layer = '0'): Entity => ({
  type: 'CIRCLE',
  layer,
  center: { x, y },
  r,
})

function rect(x: number, y: number, w: number, h: number, layer = '0'): Entity {
  return {
    type: 'POLYLINE',
    layer,
    closed: true,
    verts: [
      { x, y, bulge: 0 },
      { x: x + w, y, bulge: 0 },
      { x: x + w, y: y + h, bulge: 0 },
      { x, y: y + h, bulge: 0 },
    ],
  }
}

/** Stadium slot (two straights + two semicircle bulges). */
function slot(x: number, y: number, len: number, r: number, layer = '0'): Entity {
  return {
    type: 'POLYLINE',
    layer,
    closed: true,
    verts: [
      { x, y: y - r, bulge: 0 },
      { x: x + len, y: y - r, bulge: 1 },
      { x: x + len, y: y + r, bulge: 0 },
      { x, y: y + r, bulge: 1 },
    ],
  }
}

function star(cx: number, cy: number, rOuter: number, rInner: number, n: number, layer = '0'): Entity {
  const verts = []
  for (let i = 0; i < n * 2; i++) {
    const radius = i % 2 === 0 ? rOuter : rInner
    const angle = (Math.PI * i) / n - Math.PI / 2
    verts.push({ x: cx + radius * Math.cos(angle), y: cy + radius * Math.sin(angle), bulge: 0 })
  }
  return { type: 'POLYLINE', layer, closed: true, verts }
}

/** Demo entities exercising chaining, holes, bulges, arcs and hole-nesting. */
export function demoEntities(): Entity[] {
  const out: Entity[] = []

  // Plate with two round holes and a slot.
  out.push(rect(0, 0, 120, 80))
  out.push(circle(25, 40, 11))
  out.push(circle(95, 40, 11))
  out.push(slot(45, 62, 30, 5))

  // L-bracket built from individual lines (tests chaining).
  const bracketX = 160
  out.push(line(bracketX, 0, bracketX + 70, 0))
  out.push(line(bracketX + 70, 0, bracketX + 70, 22))
  out.push(line(bracketX + 70, 22, bracketX + 22, 22))
  out.push(line(bracketX + 22, 22, bracketX + 22, 70))
  out.push(line(bracketX + 22, 70, bracketX, 70))
  out.push(line(bracketX, 70, bracketX, 0))

  // Ring: big disc with a large hole — small parts can nest inside it.
  out.push(circle(300, 45, 42))
  out.push(circle(300, 45, 27))

  // Small discs (some fit into the ring's hole).
  out.push(circle(380, 20, 11))
  out.push(circle(380, 60, 11))

  // Star.
  out.push(star(460, 45, 34, 15, 5))

  // Triangle with an arc base (tests arc chaining).
  const triangleX = 520
  out.push(line(triangleX, 0, triangleX + 50, 0))
  out.push(line(triangleX + 50, 0, triangleX + 25, 45))
  out.push(line(triangleX + 25, 45, triangleX, 0))

  // Small rectangles.
  out.push(rect(600, 0, 34, 18))
  out.push(rect(600, 30, 34, 18))
  out.push(rect(600, 60, 26, 26))

  return out
}
