// Nest every benchmark job with the current nester and write the results —
// statistics and a drawing of each nest — to bench/out/nests.json.
//
//   npx vite-node bench/show.ts              all jobs whose files are present
//   npx vite-node bench/show.ts case voron   only jobs whose id contains a word
//
// Uses nest(), the same sequence of passes the app runs (single-threaded, in
// the TypeScript engine, so slower than the app but with identical results).

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { nest } from '../src/nest/nester'
import type { NestPart, NestResult } from '../src/nest/nester'
import { BENCH_DIR, jobAvailable, loadJob, readManifest } from './lib'
import type { LoadedJob } from './lib'

export interface JobReport {
  id: string
  title: string
  kind: string
  source: string
  license: string
  /** Fixed sheet "W x H", or "strip W wide". */
  stock: string
  gap: number
  rotationStep: number
  partTypes: number
  pieces: number
  placed: number
  sheets: number
  /** Share of the consumed stock covered by parts (a strip counts up to its used length). */
  utilization: number
  /** Used length of a strip; null for fixed sheets. */
  length: number | null
  /**
   * Stock consumed, as an absolute figure that does not jump when a job spills
   * onto one more sheet. Fixed sheets: every sheet but the emptiest counts
   * whole and the emptiest counts as the share of it inside the bounding box
   * of its parts (what is left over is a usable offcut), so 8.15 means eight
   * sheets and a bit. A strip: its used length.
   */
  consumed: number
  /** The same unit with no waste at all: part area in sheets, or part area over strip width. */
  ideal: number
  seconds: number
  warnings: string[]
  svg: string
}

function draw(loaded: LoadedJob, res: NestResult): string {
  const byId = new Map(loaded.parts.map((p) => [p.id, p]))
  const strip = res.sheetH == null
  // Fixed sheets side by side; a strip is turned to run left to right.
  const sheetW = res.sheetW
  const sheetH = res.sheetH ?? Math.max(...res.sheets.map((s) => s.usedH), 1e-9)
  const viewW = strip ? sheetH : sheetW
  const viewH = strip ? sheetW : sheetH
  // Sheets in rows of up to three, so a many-sheet job stays readable.
  const cols = strip ? 1 : Math.min(res.sheets.length, 3)
  const pitchX = viewW * 1.04
  const pitchY = viewH * 1.08
  const at = (sheet: number): [number, number] => [(sheet % cols) * pitchX, Math.floor(sheet / cols) * pitchY]
  const digits = Math.max(0, 3 - Math.floor(Math.log10(Math.max(viewW, viewH))))
  const n = (v: number): string => v.toFixed(digits)
  const out: string[] = []
  res.sheets.forEach((_, i) => {
    const [x, y] = at(i)
    out.push(`<rect class="sheet" x="${n(x)}" y="${n(y)}" width="${n(viewW)}" height="${n(viewH)}"/>`)
  })
  for (const pl of res.placements) {
    const part = byId.get(pl.partId) as NestPart
    const c = Math.cos(pl.theta)
    const s = Math.sin(pl.theta)
    const [ox, oy] = at(pl.sheet)
    const path = (pts: { x: number; y: number }[], close: boolean): string => {
      const d = pts
        .map((p, k) => {
          const lx = pl.mirror ? -p.x : p.x
          const x = lx * c - p.y * s + pl.tx
          const y = lx * s + p.y * c + pl.ty
          // y up; a strip is drawn with its length along x.
          return `${k ? 'L' : 'M'}${n(strip ? ox + y : ox + x)} ${n(strip ? x : oy + viewH - y)}`
        })
        .join('')
      return close ? d + 'Z' : d
    }
    const hue = (pl.partId * 137.508) % 360
    if (part.rings.length) {
      out.push(`<path class="part" style="--h:${hue.toFixed(0)}" d="${part.rings.map((r) => path(r, true)).join('')}"/>`)
    }
    if (part.opens.length) {
      out.push(`<path class="open" style="--h:${hue.toFixed(0)}" d="${part.opens.map((r) => path(r, false)).join('')}"/>`)
    }
  }
  const rows = Math.ceil(res.sheets.length / cols)
  const totalW = (cols - 1) * pitchX + viewW
  const totalH = (rows - 1) * pitchY + viewH
  return `<svg viewBox="0 0 ${n(totalW)} ${n(totalH)}" preserveAspectRatio="xMidYMid meet">${out.join('')}</svg>`
}

const manifest = readManifest()
const words = process.argv.slice(2)
const reports: JobReport[] = []
for (const job of manifest.jobs) {
  if (words.length && !words.some((w) => job.id.includes(w))) continue
  if (!jobAvailable(job)) {
    console.log(`${job.id}: files missing, skipped (run: node bench/fetch.mjs)`)
    continue
  }
  const loaded = loadJob(job)
  const pieces = loaded.parts.reduce((s, p) => s + p.count, 0)
  const area = loaded.parts.reduce((s, p) => s + p.area * p.count, 0)
  const t0 = performance.now()
  const res = nest(loaded.parts, loaded.opts)
  const seconds = (performance.now() - t0) / 1000
  const strip = res.sheetH == null
  const length = strip ? Math.max(...res.sheets.map((s) => s.usedH)) : null
  // For a strip, the nester's own figure is against its bounding box; the
  // benchmark convention is parts over (strip width x used length).
  const placedArea = res.placements.reduce((s, pl) => s + loaded.parts.find((p) => p.id === pl.partId)!.area, 0)
  const utilization = strip ? placedArea / (res.sheetW * length!) : res.utilization
  const emptiest = Math.min(...res.sheets.map((s) => (s.usedW * s.usedH) / (res.sheetW * (res.sheetH ?? 1))))
  const consumed = strip ? length! : res.sheets.length - 1 + Math.min(1, emptiest)
  const report: JobReport = {
    id: job.id,
    title: job.title,
    kind: job.kind,
    source: manifest.sources[job.source].repo ?? 'this repository',
    license: manifest.sources[job.source].license,
    stock: strip ? `strip ${res.sheetW} wide` : `${res.sheetW} × ${res.sheetH}`,
    gap: loaded.opts.gap,
    rotationStep: loaded.opts.rotationStep,
    partTypes: loaded.parts.length,
    pieces,
    placed: res.placements.length,
    sheets: res.sheets.length,
    utilization,
    length,
    consumed,
    ideal: strip ? placedArea / res.sheetW : placedArea / (res.sheetW * res.sheetH!),
    seconds,
    warnings: loaded.warnings,
    svg: draw(loaded, res),
  }
  reports.push(report)
  console.log(
    `${job.id}: ${report.placed}/${pieces} placed, ` +
      (strip ? `length ${length!.toFixed(2)} (no waste: ${report.ideal.toFixed(2)}), ` : `${report.sheets} sheet(s), ${consumed.toFixed(2)} consumed (no waste: ${report.ideal.toFixed(2)}), `) +
      `${(utilization * 100).toFixed(1)} % used, ${seconds.toFixed(1)} s` +
      (area > 0 && report.placed < pieces ? '  << NOT ALL PLACED' : '')
  )
}
const outDir = join(BENCH_DIR, 'out')
mkdirSync(outDir, { recursive: true })
writeFileSync(join(outDir, 'nests.json'), JSON.stringify(reports))
console.log(`\nwrote ${join(outDir, 'nests.json')}`)
