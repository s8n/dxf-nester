import { tsRaster } from '../src/nest/nester'
import type { NestContext, PassSpec, Placement } from '../src/nest/nester'

/**
 * A placement pass on the pixel grid alone: every part stays where the grid
 * search puts it, with none of the exact positioning runPassSpec() adds. This
 * is the "before" that the compaction tests compare against.
 */
export function gridPass(ctx: NestContext, spec: PassSpec): Placement[] {
  const engine = tsRaster(ctx)
  engine.beginPass(spec.policy, 0, false)
  const out: Placement[] = []
  for (const instance of spec.order) {
    const fit = engine.place(instance, -1, false)
    if (!fit) continue
    engine.stamp(fit.sheet, fit.mask, fit.x, fit.y, false, false)
    out.push({
      partId: fit.partId,
      sheet: fit.sheet,
      theta: fit.theta,
      mirror: fit.mirror,
      tx: ctx.margin + fit.x * ctx.res - fit.offX,
      ty: ctx.margin + fit.y * ctx.res - fit.offY,
    })
  }
  return out
}
