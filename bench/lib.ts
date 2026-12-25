// Loading benchmark jobs: turns a manifest entry into the parts and options the
// nester takes. DXF jobs go through the same parser and part builder as the
// app; ESICUP instances (the academic irregular-nesting benchmarks) are read
// from their XML directly.

import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseDxf } from '../src/dxf/parse'
import { transformEntity } from '../src/dxf/transform'
import type { Entity } from '../src/dxf/types'
import { polygonArea } from '../src/geom'
import type { Pt } from '../src/geom'
import { initCoreSync, nest } from '../src/nest/core'
import type { NestOptions, NestPart, NestResult } from '../src/nest/core'
import { buildParts, resetPartIds } from '../src/parts'
import type { GroupingMode } from '../src/parts'

export const BENCH_DIR = dirname(fileURLToPath(import.meta.url))
export const DATA_DIR = join(BENCH_DIR, 'data')

export interface Source {
  /** Git repository the files come from, and the exact commit; null for files
   * that live in this repository (paths are then relative to its root). */
  repo: string | null
  commit: string | null
  license: string
  /** Paths (files or folders) to check out. */
  paths: string[]
}

export interface Job {
  id: string
  title: string
  /** What kind of work this is, in a few words (shown in reports). */
  kind: string
  source: string
  /** 'dxf': files are DXF drawings. 'esicup': one ESICUP nesting XML. */
  format: 'dxf' | 'esicup'
  /** Paths inside the source checkout. */
  files: string[]
  /** How entities are grouped into parts (DXF jobs; default auto). */
  grouping?: GroupingMode
  /** Copies of every part (DXF jobs; default 1). ESICUP carries its own quantities. */
  copies?: number
  /** Copies of the parts in one file, by its path in `files` (DXF jobs): for kits
   * that cut some parts several times. Multiplies `copies`; files not listed: 1. */
  counts?: Record<string, number>
  /** Only entities on these layers (DXF jobs; default all): for drawings that carry
   * engraving, notes or dimensions on layers of their own. */
  layers?: string[]
  /** Read each of `layers` as a drawing of its own (DXF jobs): for files with
   * several sheets of parts stacked over each other, a layer each. */
  layersApart?: boolean
  /** Multiply every coordinate (DXF jobs; default 1): for drawings in metres or
   * other units, so that sizes, spacing and tolerances are in millimetres. */
  scale?: number
  /** Leave out parts that are only open lines. Some drawings carry the outline
   * of the sheet they were laid out on, or dimension lines, as loose polylines;
   * someone nesting the file would delete those first. */
  closedOnly?: boolean
  /** Turn every part by its own arbitrary angle before nesting (the number seeds
   * the angles): the same job as if it had been drawn askew. */
  skew?: number
  /** Sheet: width, and height for fixed-size sheets (omit for an endless strip). */
  sheet?: { width: number; height?: number; margin?: number }
  /** No sheet at all (the app's Auto mode): the nest's bounding box is what counts. */
  auto?: boolean
  gap?: number
  rotationStep?: number
  note?: string
  /** Published densities (percent) to measure a strip job against, and which entry of
   * manifest.references they are from. */
  reference?: { from: string; best: number; previousBest?: number; packingsolver?: number }
}

export interface Manifest {
  sources: Record<string, Source>
  references?: Record<string, { what: string; repo?: string; commit?: string; path?: string; license?: string }>
  jobs: Job[]
}

/**
 * What a job's result depends on, besides the nester itself: its definition, the
 * files' repository and commit, and how it is run. A saved result whose
 * fingerprint differs from the job's now is out of date. (The license is left out:
 * correcting it changes no nest.) ESICUP jobs also carry how their files are read:
 * results from before the pieces were turned with the strip are out of date.
 */
export function jobFingerprint(job: Job, manifest: Manifest, run: { improve: number; tighten: boolean }): string {
  const source = manifest.sources[job.source]
  const what = JSON.stringify({ job, repo: source?.repo ?? null, commit: source?.commit ?? null, paths: source?.paths ?? [], run, ...(job.format === 'esicup' ? { reading: 'turned with the strip' } : {}) })
  return createHash('sha256').update(what).digest('hex').slice(0, 16)
}

export function readManifest(): Manifest {
  return JSON.parse(readFileSync(join(BENCH_DIR, 'manifest.json'), 'utf8')) as Manifest
}

export interface LoadedJob {
  job: Job
  parts: NestPart[]
  /** Part id -> short label for reports. */
  names: Map<number, string>
  opts: NestOptions
  warnings: string[]
}

/** Where a job's file is on disk: fetched sources under bench/data, local ones in the repository. */
export function jobFile(job: Job, file: string): string {
  return job.source === 'local' ? join(BENCH_DIR, '..', file) : join(DATA_DIR, job.source, file)
}

/** True if every file of the job is there (fetched sources: see fetch.mjs). */
export function jobAvailable(job: Job): boolean {
  return job.files.every((f) => existsSync(jobFile(job, f)))
}

export function loadJob(job: Job): LoadedJob {
  const warnings: string[] = []
  const names = new Map<number, string>()
  let parts: NestPart[]
  let rotationStep = job.rotationStep ?? 90
  let sheet = job.sheet

  if (job.format === 'esicup') {
    const instance = parseEsicup(readFileSync(jobFile(job, job.files[0]), 'utf8'))
    parts = instance.pieces.map((piece, i) => {
      names.set(i + 1, piece.id)
      return toNestPart(i + 1, piece.ring, piece.quantity)
    })
    rotationStep = job.rotationStep ?? instance.rotationStep
    sheet = job.sheet ?? { width: instance.stripWidth }
  } else {
    resetPartIds()
    parts = []
    for (const file of job.files) {
      const { entities: drawn, warnings: fileWarnings } = parseDxf(readFileSync(jobFile(job, file), 'utf8'))
      const entities = job.scale ? drawn.map((entity) => transformEntity(entity as Entity, { scale: job.scale }, 0.05)) : drawn
      for (const text of fileWarnings) warnings.push(`${file}: ${text}`)
      const label = file.split('/').pop()!.replace(/\.dxf$/i, '')
      // Each drawing in the file: a set of layers, or everything.
      const drawings: (string[] | null)[] = job.layers && job.layersApart ? job.layers.map((layer) => [layer]) : [job.layers ?? null]
      for (const layers of drawings) {
        const built = buildParts(label, (layers ? entities.filter((entity) => layers.includes(entity.layer)) : entities) as Entity[], { mode: job.grouping ?? 'auto', joinTol: 0.01, curveTol: 0.05 })
        for (const part of built) {
          if (job.closedOnly && part.rings.length === 0) continue
          names.set(part.id, part.name)
          parts.push({ id: part.id, rings: part.rings, opens: part.opens, width: part.width, height: part.height, area: part.area, count: (job.copies ?? 1) * (job.counts?.[file] ?? 1) })
        }
      }
    }
  }
  if (job.skew != null) parts = parts.map((p) => skewed(p, job.skew!))
  if (!sheet && !job.auto) throw new Error(`job ${job.id}: no sheet given`)
  return {
    job,
    parts,
    names,
    warnings,
    opts: {
      gap: job.gap ?? 0,
      margin: job.auto ? 0 : (sheet!.margin ?? 0),
      resolution: null,
      sheetWidth: job.auto ? null : sheet!.width,
      sheetHeight: job.auto ? null : (sheet!.height ?? null),
      rotationStep,
      mirror: false,
      // An instance's allowed angles are part of the problem; do not add to them.
      exactRotations: job.format === 'esicup',
    },
  }
}

function toNestPart(id: number, ring: Pt[], count: number): NestPart {
  const minX = Math.min(...ring.map((p) => p.x))
  const minY = Math.min(...ring.map((p) => p.y))
  const local = ring.map((p) => ({ x: p.x - minX, y: p.y - minY }))
  return {
    id,
    rings: [local],
    opens: [],
    width: Math.max(...local.map((p) => p.x)),
    height: Math.max(...local.map((p) => p.y)),
    area: Math.abs(polygonArea(local)),
    count,
  }
}

export interface EsicupInstance {
  name: string
  /** The fixed dimension of the strip the pieces are packed into. */
  stripWidth: number
  /** 0 = no rotation, 180 = may be turned over, 90 = quarter turns. */
  rotationStep: number
  pieces: { id: string; quantity: number; ring: Pt[] }[]
}

/**
 * Read an ESICUP "nesting" XML: a board (a strip of fixed width), and a lot of
 * pieces, each a polygon with a quantity and the angles it may be turned to.
 * The files are regular enough that a few patterns do; no XML library needed.
 */
export function parseEsicup(xml: string): EsicupInstance {
  const polygons = new Map<string, Pt[]>()
  for (const polygonMatch of xml.matchAll(/<polygon id="([^"]+)"[^>]*>([\s\S]*?)<\/polygon>/g)) {
    const ring: Pt[] = []
    for (const segment of polygonMatch[2].matchAll(/<segment\b([^>]*)\/>/g)) {
      const attr = (name: string): number => parseFloat(new RegExp(`\\b${name}="([^"]*)"`).exec(segment[1])![1])
      ring.push({ x: attr('x0'), y: attr('y0') })
    }
    polygons.set(polygonMatch[1], ring)
  }
  const section = (tag: string): string => new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(xml)?.[1] ?? ''
  const pieceList = (body: string) =>
    [...body.matchAll(/<piece id="([^"]+)" quantity="(\d+)">([\s\S]*?)<\/piece>/g)].map((pieceMatch) => ({
      id: pieceMatch[1],
      quantity: parseInt(pieceMatch[2], 10),
      angles: [...pieceMatch[3].matchAll(/<enumeration angle="([^"]+)"/g)].map((angleMatch) => parseFloat(angleMatch[1])),
      polygon: /idPolygon="([^"]+)"/.exec(pieceMatch[3])![1],
    }))

  const board = polygons.get(pieceList(section('boards'))[0].polygon)!
  const ys = board.map((p) => p.y)
  const lot = pieceList(section('lot'))
  const angles = new Set(lot.flatMap((p) => p.angles))
  return {
    name: /<name>([^<]*)<\/name>/.exec(xml)?.[1] ?? '',
    stripWidth: Math.max(...ys) - Math.min(...ys),
    rotationStep: angles.has(90) ? 90 : angles.has(180) ? 180 : 0,
    // The instances fix the strip's height (y) and leave its length (x) open; the
    // nester fixes x and leaves y open. So everything is given a quarter turn:
    // without it, pieces that may not turn by 90 degrees lie the wrong way in the
    // strip, which is another problem than the published one.
    pieces: lot.map((p) => ({ id: p.id, quantity: p.quantity, ring: polygons.get(p.polygon)!.map(({ x, y }) => ({ x: -y, y: x })) })),
  }
}

export interface Measured {
  pieces: number
  placed: number
  sheets: number
  /** Fixed-size sheets, a strip of fixed width, or no sheet at all (Auto). */
  mode: 'sheets' | 'strip' | 'auto'
  /** The nest's bounding box, for a job without a sheet; else null. */
  box: [number, number] | null
  /** Used length of a strip; null otherwise. */
  length: number | null
  /**
   * Stock consumed, as an absolute figure that does not jump when a job spills
   * onto one more sheet. Fixed sheets: the sheets used minus the leftover worth
   * keeping at the default rules: free rectangles of at least 3 % of a sheet,
   * narrow ones counted in part or not at all, the drop from a frame's window
   * included. So 8.15 means eight sheets and a
   * bit. A strip: its used length. No sheet: the area of the nest's bounding box.
   */
  consumed: number
  /** The same unit with no waste at all: part area in sheets, part area over strip width, or part area. */
  ideal: number
  /** Share of the consumed stock covered by parts (a strip counts up to its used length). */
  utilization: number
}

export function measure(loaded: LoadedJob, result: NestResult): Measured {
  const areaOf = new Map(loaded.parts.map((p) => [p.id, p.area]))
  const placedArea = result.placements.reduce((sum, placement) => sum + areaOf.get(placement.partId)!, 0)
  const auto = loaded.opts.sheetWidth == null
  const strip = !auto && result.sheetH == null
  const length = strip ? Math.max(0, ...result.sheets.map((sheet) => sheet.usedH)) : null
  const box: [number, number] | null = auto ? [result.sheets[0]?.usedW ?? 0, result.sheets[0]?.usedH ?? 0] : null
  // Fixed sheets: the sheets used, minus the leftover worth keeping, as the
  // nester measures it (the jobs leave the leftover rules at their defaults).
  const sheetArea = result.sheetW * (result.sheetH ?? 1)
  const kept = strip || auto ? 0 : result.leftover.worth / sheetArea
  return {
    pieces: loaded.parts.reduce((sum, p) => sum + p.count, 0),
    placed: result.placements.length,
    sheets: result.sheets.length,
    mode: auto ? 'auto' : strip ? 'strip' : 'sheets',
    box,
    length,
    consumed: box ? box[0] * box[1] : strip ? length! : result.sheets.length - kept,
    ideal: box ? placedArea : strip ? placedArea / result.sheetW : placedArea / (result.sheetW * result.sheetH!),
    // For a strip the nester's own figure is against its bounding box; the
    // benchmark convention is parts over (strip width x used length).
    utilization: box ? placedArea / Math.max(box[0] * box[1], 1e-9) : strip ? placedArea / (result.sheetW * length!) : result.utilization,
  }
}

/** The part turned by a pseudo-random angle that depends only on the seed and its id. */
function skewed(part: NestPart, seed: number): NestPart {
  // Small integer hash -> an angle between 5 and 85 degrees, clear of the axes.
  let hash = (seed * 2654435761 + part.id * 40503) >>> 0
  hash = ((hash ^ (hash >>> 15)) * 2246822519) >>> 0
  const angle = ((5 + ((hash >>> 8) % 8000) / 100) * Math.PI) / 180
  const cos = Math.cos(angle)
  const sin = Math.sin(angle)
  const turn = (pts: Pt[]): Pt[] => pts.map((p) => ({ x: p.x * cos - p.y * sin, y: p.x * sin + p.y * cos }))
  const rings = part.rings.map(turn)
  const opens = part.opens.map(turn)
  const all = [...rings, ...opens].flat()
  const minX = Math.min(...all.map((p) => p.x))
  const minY = Math.min(...all.map((p) => p.y))
  for (const p of all) {
    p.x -= minX
    p.y -= minY
  }
  return { ...part, rings, opens, width: Math.max(...all.map((p) => p.x)), height: Math.max(...all.map((p) => p.y)) }
}

let coreReady = false

/** Nest a job on the Rust core, start to finish (nest-core, as built into
 * nest-core/pkg: what the app runs), trying `improve` layouts after the planned passes. */
export function nestJob(loaded: LoadedJob, improve: number): NestResult {
  if (!coreReady) {
    initCoreSync({ module: readFileSync(join(BENCH_DIR, '..', 'nest-core', 'pkg', 'nest_core_bg.wasm')) })
    coreReady = true
  }
  return nest(loaded.parts, loaded.opts, improve)
}
