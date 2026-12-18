import { cos, sin } from './trig'
import type { NestSession } from '../../nest-core/pkg/nest_core'
import type { NestContext, RasterEngine } from './nester'

/** The Rust/WASM RasterEngine: a thin adapter over a nest-core session. */
export function wasmRaster(session: NestSession): RasterEngine {
  return {
    beginPass: (policy, pool, fill) => session.beginPass(policy, pool, fill),
    place(instance, target, overhang) {
      const r = session.place(instance, target, overhang)
      if (r.length === 0) return null
      return {
        sheet: r[0],
        mask: r[1],
        x: r[2],
        y: r[3],
        partId: r[4],
        theta: r[5],
        mirror: r[6] !== 0,
        offX: r[7],
        offY: r[8],
        wU: r[9],
        hU: r[10],
      }
    },
    stamp: (sheet, mask, x, y, spanX, spanY) => session.stamp(sheet, mask, x, y, spanX, spanY),
    sheetCount: () => session.sheetCount(),
    maskOf(instance, theta, mirror) {
      const r = session.maskOf(instance, theta, mirror)
      return r.length === 0 ? null : { mask: r[0], offX: r[1], offY: r[2], wU: r[3], hU: r[4] }
    },
    block: (sheet, x0, y0, x1, y1) => session.block(sheet, x0, y0, x1, y1),
    sheetLeftover(placements, w, h, rules) {
      // The turn goes over as cosine and sine, so both engines use the same values.
      const flat = new Float64Array(placements.length * 6)
      placements.forEach((pl, i) => flat.set([pl.partId, pl.mirror ? 1 : 0, cos(pl.theta), sin(pl.theta), pl.tx, pl.ty], i * 6))
      const r = session.sheetLeftover(flat, w, h, rules.minShare, rules.minWidth)
      const pieces = []
      for (let k = 0; k < r.length; k += 5) pieces.push({ sheet: 0, x: r[k], y: r[k + 1], w: r[k + 2], h: r[k + 3], weight: r[k + 4] })
      return pieces
    },
  }
}

/**
 * Each part's allowed orientations as JSON ({ partId: degrees[] }), the third
 * argument of the NestSession constructor. They are worked out once, in
 * TypeScript, and handed over, so both engines use the very same angles.
 */
export function rotationsJson(ctx: NestContext): string {
  return JSON.stringify(Object.fromEntries(ctx.partRotations))
}
