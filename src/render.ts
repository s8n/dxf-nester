import type { Pt } from './geom'
import type { Part } from './parts'
import type { NestResult } from './nest/core'

export function partColor(id: number, alpha = 0.55): string {
  const hue = (id * 137.508) % 360
  return `hsla(${hue.toFixed(1)}, 65%, 58%, ${alpha})`
}

export interface View {
  k: number
  x: number
  y: number
}

export class CanvasView {
  readonly canvas: HTMLCanvasElement
  view: View = { k: 1, x: 0, y: 0 }
  private draw: () => void

  constructor(canvas: HTMLCanvasElement, draw: (ctx: CanvasRenderingContext2D, view: View) => void) {
    this.canvas = canvas
    this.draw = () => {
      const ctx = canvas.getContext('2d')!
      const dpr = window.devicePixelRatio || 1
      const w = canvas.clientWidth
      const h = canvas.clientHeight
      if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
        canvas.width = Math.round(w * dpr)
        canvas.height = Math.round(h * dpr)
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      ctx.clearRect(0, 0, w, h)
      draw(ctx, this.view)
    }
    // Pan with one pointer, pinch-zoom with two. Every pointer that is down
    // is tracked; each move is applied as the change of the pointers' centre
    // (pan) and, with two or more, of their spread around it (zoom).
    const pointers = new Map<number, Pt>()
    const local = (e: PointerEvent): Pt => {
      const rect = canvas.getBoundingClientRect()
      return { x: e.clientX - rect.left, y: e.clientY - rect.top }
    }
    /** Centre of the pointers that are down and their mean distance from it. */
    const grip = (): { cx: number; cy: number; spread: number } => {
      let cx = 0
      let cy = 0
      for (const p of pointers.values()) {
        cx += p.x
        cy += p.y
      }
      cx /= pointers.size
      cy /= pointers.size
      let spread = 0
      for (const p of pointers.values()) spread += Math.hypot(p.x - cx, p.y - cy)
      return { cx, cy, spread: spread / pointers.size }
    }
    canvas.addEventListener('pointerdown', (e) => {
      pointers.set(e.pointerId, local(e))
      canvas.setPointerCapture(e.pointerId)
    })
    canvas.addEventListener('pointermove', (e) => {
      if (!pointers.has(e.pointerId)) return
      const before = grip()
      pointers.set(e.pointerId, local(e))
      const after = grip()
      // Zoom about the old centre, then move that centre to the new one.
      const zoom = before.spread > 1 && after.spread > 1 ? after.spread / before.spread : 1
      this.view.x = after.cx - (before.cx - this.view.x) * zoom
      this.view.y = after.cy - (before.cy - this.view.y) * zoom
      this.view.k *= zoom
      this.request()
    })
    // A pointer also goes away when the browser takes it (a system gesture,
    // losing capture), not only on a clean release. Lifting one finger of a
    // pinch leaves the other panning from where it is.
    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) {
      canvas.addEventListener(type, (e) => pointers.delete(e.pointerId))
    }
    canvas.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault()
        const rect = canvas.getBoundingClientRect()
        const mouseX = e.clientX - rect.left
        const mouseY = e.clientY - rect.top
        const zoom = Math.exp(-e.deltaY * 0.0015)
        this.view.x = mouseX - (mouseX - this.view.x) * zoom
        this.view.y = mouseY - (mouseY - this.view.y) * zoom
        this.view.k *= zoom
        this.request()
      },
      { passive: false },
    )
    // On a resize, redraw at once: the observer runs before the browser paints,
    // so the old picture is never shown stretched to the new size (switching
    // tabs on a phone resizes the preview). The view keeps its centre.
    let size = { w: canvas.clientWidth, h: canvas.clientHeight }
    new ResizeObserver(() => {
      const now = { w: canvas.clientWidth, h: canvas.clientHeight }
      if (now.w === size.w && now.h === size.h) return
      if (size.w > 0 && size.h > 0) {
        this.view.x += (now.w - size.w) / 2
        this.view.y += (now.h - size.h) / 2
      }
      size = now
      if (this.raf) {
        cancelAnimationFrame(this.raf)
        this.raf = 0
      }
      this.draw()
    }).observe(canvas)
  }

  private raf = 0
  request(): void {
    if (this.raf) return
    this.raf = requestAnimationFrame(() => {
      this.raf = 0
      this.draw()
    })
  }

  /** Fit a world-space bbox (y up) into the canvas with padding. */
  fit(minX: number, minY: number, maxX: number, maxY: number): void {
    const w = this.canvas.clientWidth
    const h = this.canvas.clientHeight
    const boxW = Math.max(maxX - minX, 1e-9)
    const boxH = Math.max(maxY - minY, 1e-9)
    const k = Math.min((w * 0.9) / boxW, (h * 0.9) / boxH)
    this.view.k = k
    this.view.x = w / 2 - k * (minX + boxW / 2)
    this.view.y = h / 2 + k * (minY + boxH / 2)
    this.request()
  }

  /** Convert world (y up) to screen. */
  toScreen(p: Pt): Pt {
    return { x: this.view.x + this.view.k * p.x, y: this.view.y - this.view.k * p.y }
  }
}

/** Where a part is drawn: world = R(theta) * Mirror(local) + (tx, ty). */
export interface PartPose {
  theta: number
  mirror: boolean
  tx: number
  ty: number
}

interface PartPaths {
  rings: Path2D | null
  opens: Path2D | null
}

// A part's outline in its own coordinates, built once. Drawing a placement is
// then a canvas transform plus a fill, instead of mapping every point of every
// copy on every frame.
const pathCache = new WeakMap<Part, PartPaths>()

function partPaths(part: Part): PartPaths {
  let paths = pathCache.get(part)
  if (paths) return paths
  const build = (polys: Pt[][], close: boolean): Path2D | null => {
    if (polys.length === 0) return null
    const path = new Path2D()
    for (const pts of polys) {
      pts.forEach((p, i) => (i === 0 ? path.moveTo(p.x, p.y) : path.lineTo(p.x, p.y)))
      if (close) path.closePath()
    }
    return path
  }
  paths = { rings: build(part.rings, true), opens: build(part.opens, false) }
  pathCache.set(part, paths)
  return paths
}

export function drawPartShape(
  ctx: CanvasRenderingContext2D,
  view: View,
  part: Part,
  pose: PartPose,
  fill: string,
  stroke: string,
): void {
  const { rings, opens } = partPaths(part)
  const k = view.k
  const cos = Math.cos(pose.theta)
  const sin = Math.sin(pose.theta)
  const flip = pose.mirror ? -1 : 1
  ctx.save()
  // local -> world (mirror, rotate, translate) -> screen (scale, y up).
  ctx.transform(k * cos * flip, -k * sin * flip, -k * sin, -k * cos, view.x + k * pose.tx, view.y - k * pose.ty)
  ctx.strokeStyle = stroke
  if (rings) {
    ctx.fillStyle = fill
    ctx.fill(rings, 'evenodd')
    ctx.lineWidth = 1.2 / k // constant on screen
    ctx.stroke(rings)
  }
  if (opens) {
    ctx.lineWidth = 1 / k
    ctx.stroke(opens)
  }
  ctx.restore()
}

export interface SheetLayout {
  /** World-space x offset of each sheet (sheets are laid side by side). */
  offsets: number[]
  gapBetween: number
  totalW: number
  totalH: number
}

export function layoutSheets(result: NestResult): SheetLayout {
  const n = result.sheets.length
  const gapBetween = Math.max(result.sheetW * 0.06, 10 * result.resolution, 5)
  const offsets: number[] = []
  let x = 0
  let totalH = 0
  for (let i = 0; i < n; i++) {
    offsets.push(x)
    const w = result.sheetH != null ? result.sheetW : Math.max(result.sheets[i].usedW, result.sheetW * 0.05)
    x += w + gapBetween
    totalH = Math.max(totalH, result.sheetH ?? result.sheets[i].usedH)
  }
  return { offsets, gapBetween, totalW: Math.max(x - gapBetween, 1e-9), totalH }
}
