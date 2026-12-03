import type { NestSession } from '../../nest-core/pkg/nest_core'
import type { RasterEngine } from './nester'

/** The Rust/WASM RasterEngine: a thin adapter over a nest-core session. */
export function wasmRaster(session: NestSession): RasterEngine {
  return {
    beginPass: (policy, pool) => session.beginPass(policy, pool),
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
  }
}
