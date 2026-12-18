// Loading benchmark jobs: turns a manifest entry into the parts and options the
// nester takes. DXF jobs go through the same parser and part builder as the
// app; ESICUP instances (the academic irregular-nesting benchmarks) are read
// from their XML directly.

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseDxf } from '../src/dxf/parse'
import type { Entity } from '../src/dxf/types'
import { polygonArea } from '../src/geom'
import type { Pt } from '../src/geom'
import type { NestOptions, NestPart } from '../src/nest/nester'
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
  /** Leave out parts that are only open lines. Some drawings carry the outline
   * of the sheet they were laid out on, or dimension lines, as loose polylines;
   * someone nesting the file would delete those first. */
  closedOnly?: boolean
  /** Sheet: width, and height for fixed-size sheets (omit for an endless strip). */
  sheet?: { width: number; height?: number; margin?: number }
  gap?: number
  rotationStep?: number
  note?: string
}

export interface Manifest {
  sources: Record<string, Source>
  jobs: Job[]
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
    const inst = parseEsicup(readFileSync(jobFile(job, job.files[0]), 'utf8'))
    parts = inst.pieces.map((p, i) => {
      names.set(i + 1, p.id)
      return toNestPart(i + 1, p.ring, p.quantity)
    })
    rotationStep = job.rotationStep ?? inst.rotationStep
    sheet = job.sheet ?? { width: inst.stripWidth }
  } else {
    resetPartIds()
    parts = []
    for (const file of job.files) {
      const { entities, warnings: w } = parseDxf(readFileSync(jobFile(job, file), 'utf8'))
      for (const text of w) warnings.push(`${file}: ${text}`)
      const label = file.split('/').pop()!.replace(/\.dxf$/i, '')
      const built = buildParts(label, entities as Entity[], { mode: job.grouping ?? 'auto', joinTol: 0.01, curveTol: 0.05 })
      for (const p of built) {
        if (job.closedOnly && p.rings.length === 0) continue
        names.set(p.id, p.name)
        parts.push({ id: p.id, rings: p.rings, opens: p.opens, width: p.width, height: p.height, area: p.area, count: job.copies ?? 1 })
      }
    }
  }
  if (!sheet) throw new Error(`job ${job.id}: no sheet given`)
  return {
    job,
    parts,
    names,
    warnings,
    opts: {
      gap: job.gap ?? 0,
      margin: sheet.margin ?? 0,
      resolution: null,
      sheetWidth: sheet.width,
      sheetHeight: sheet.height ?? null,
      rotationStep,
      mirror: false,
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
  for (const m of xml.matchAll(/<polygon id="([^"]+)"[^>]*>([\s\S]*?)<\/polygon>/g)) {
    const ring: Pt[] = []
    for (const seg of m[2].matchAll(/<segment\b([^>]*)\/>/g)) {
      const attr = (name: string): number => parseFloat(new RegExp(`\\b${name}="([^"]*)"`).exec(seg[1])![1])
      ring.push({ x: attr('x0'), y: attr('y0') })
    }
    polygons.set(m[1], ring)
  }
  const section = (tag: string): string => new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(xml)?.[1] ?? ''
  const pieceList = (body: string) =>
    [...body.matchAll(/<piece id="([^"]+)" quantity="(\d+)">([\s\S]*?)<\/piece>/g)].map((m) => ({
      id: m[1],
      quantity: parseInt(m[2], 10),
      angles: [...m[3].matchAll(/<enumeration angle="([^"]+)"/g)].map((a) => parseFloat(a[1])),
      polygon: /idPolygon="([^"]+)"/.exec(m[3])![1],
    }))

  const board = polygons.get(pieceList(section('boards'))[0].polygon)!
  const ys = board.map((p) => p.y)
  const lot = pieceList(section('lot'))
  const angles = new Set(lot.flatMap((p) => p.angles))
  return {
    name: /<name>([^<]*)<\/name>/.exec(xml)?.[1] ?? '',
    stripWidth: Math.max(...ys) - Math.min(...ys),
    rotationStep: angles.has(90) ? 90 : angles.has(180) ? 180 : 0,
    pieces: lot.map((p) => ({ id: p.id, quantity: p.quantity, ring: polygons.get(p.polygon)! })),
  }
}
