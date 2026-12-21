// Drawing units. A DXF's coordinates are plain numbers; a file may say what
// they are in ($INSUNITS), and many say nothing or say it wrongly. So nothing
// is ever converted here: the app points out what does not go together, and
// keeps its tolerances sensible for a drawing in metres.

import type { Entity } from './dxf/types'
import { bboxOf, emptyBBox } from './geom'
import { sampleEntityPoints } from './dxf/transform'

const NAMES: Record<number, string> = {
  1: 'inches',
  2: 'feet',
  4: 'millimetres',
  5: 'centimetres',
  6: 'metres',
  8: 'microinches',
  9: 'mils',
  10: 'yards',
  13: 'micrometres',
  14: 'decimetres',
}

/** The unit an $INSUNITS value stands for; null for none, or one no part is drawn in. */
export function unitName(code: number): string | null {
  return NAMES[code] ?? null
}

/** The unit every file that names one agrees on; null if none does or they differ. */
export function commonUnit(codes: number[]): string | null {
  const names = new Set(codes.map(unitName).filter((name) => name !== null))
  return names.size === 1 ? [...names][0] : null
}

/** What to tell the user when files name different units; null when they do not. */
export function unitConflict(files: { name: string; units: number }[]): string | null {
  const byUnit = new Map<string, string[]>()
  for (const file of files) {
    const unit = unitName(file.units)
    if (unit) byUnit.set(unit, [...(byUnit.get(unit) ?? []), file.name])
  }
  if (byUnit.size < 2) return null
  const list = [...byUnit].map(([unit, names]) => `${names.slice(0, 2).join(', ')}${names.length > 2 ? ` and ${names.length - 2} more` : ''} in ${unit}`)
  return `These files say they use different units: ${list.join('; ')}. Sizes are taken as they are, not converted: check them in the parts list.`
}

/** The larger side of the box around a drawing. */
export function drawingSize(entities: Entity[]): number {
  const box = emptyBBox()
  for (const entity of entities) bboxOf(sampleEntityPoints(entity, Infinity).pts, box)
  return Number.isFinite(box.minX) ? Math.max(box.maxX - box.minX, box.maxY - box.minY) : 0
}

/** A whole drawing smaller than this is taken to be in metres (or another large unit). */
export const TINY_DRAWING = 2

/**
 * The tolerances to read a drawing with. They are set in drawing units, for
 * drawings hundreds of units across; in a drawing made in metres 0.01 is a
 * centimetre and would join holes to edges, so there they are held to a
 * share of its size.
 */
export function fitTolerances(size: number, tolerances: { joinTol: number; curveTol: number }): { joinTol: number; curveTol: number } {
  if (!(size > 0) || size >= TINY_DRAWING) return tolerances
  return { joinTol: Math.min(tolerances.joinTol, size * 1e-4), curveTol: Math.min(tolerances.curveTol, size * 5e-5) }
}
