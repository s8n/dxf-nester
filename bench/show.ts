// Nest every benchmark job with the current nester and write the results —
// statistics and a drawing of each nest — to bench/out/nests.json.
//
//   npx vite-node bench/show.ts              all jobs whose files are present
//   npx vite-node bench/show.ts case voron   only jobs whose id contains a word
//   npx vite-node bench/show.ts -- --parallel 8   nest up to 8 jobs at a time, each in its own process
//   npx vite-node bench/show.ts -- --tighten then "Tighten the nest" at its default amount of work, where it applies
//                                            (strips and jobs without a sheet); each job keeps its figure from before
//
// Uses nest(), the same sequence of passes the app runs, on the same Rust
// engine (one pass after the other, so slower than the app's worker pool).

import { spawn } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { beginTighten, createNestContext, endPhase, phaseBest, runPhase, tightenMoves } from '../src/nest/core'
import type { NestPart, NestResult } from '../src/nest/core'
import { nestJob, BENCH_DIR, jobAvailable, loadJob, measure, readManifest } from './lib'
import type { Job, LoadedJob } from './lib'

export interface JobReport {
  id: string
  title: string
  kind: string
  source: string
  license: string
  /** Fixed sheet "W x H", "strip W wide", or "no sheet". */
  stock: string
  /** Fixed-size sheets, a strip of fixed width, or no sheet at all (Auto). */
  mode: 'sheets' | 'strip' | 'auto'
  /** The nest's bounding box, for a job without a sheet; else null. */
  box: [number, number] | null
  /** With --tighten, where it applies: the moves made, their time, and the stock consumed before. */
  tightened: { moves: number; seconds: number; before: number } | null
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
   * onto one more sheet. Fixed sheets: the sheets used minus the leftover worth
   * keeping (see measure() in lib.ts). A strip: its used length. No sheet: the
   * area of the nest's bounding box.
   */
  consumed: number
  /** The same unit with no waste at all: part area in sheets, or part area over strip width. */
  ideal: number
  seconds: number
  /** Published densities for the instance, in percent, and which entry of manifest.references they are from. */
  reference: { from: string; best: number; previousBest?: number; packingsolver?: number } | null
  warnings: string[]
  svg: string
}

function draw(loaded: LoadedJob, res: NestResult): string {
  const byId = new Map(loaded.parts.map((p) => [p.id, p]))
  const strip = res.sheetH == null
  // Fixed sheets side by side; a strip is turned to run left to right. Without
  // a sheet the outline drawn is the nest's bounding box.
  const sheetW = loaded.opts.sheetWidth == null ? Math.max(res.sheets[0]?.usedW ?? 0, 1e-9) : res.sheetW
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
const args = process.argv.slice(2)
// --improve N: extra "keep improving" layouts per job (default: the app's 200; 0 = first nest only).
const at = args.indexOf('--improve')
const improve = at >= 0 ? Math.max(0, parseInt(args[at + 1] ?? '', 10) || 0) : 200
const tighten = args.includes('--tighten')
// --parallel N: up to N jobs at a time, each in a process of its own (this script again, with --job).
const flagValue = (name: string): string | null => (args.indexOf(name) >= 0 ? (args[args.indexOf(name) + 1] ?? '') : null)
const parallel = Math.max(1, parseInt(flagValue('--parallel') ?? '1', 10) || 1)
const only1 = flagValue('--job')
const valued = ['--improve', '--parallel', '--job']
const words = args.filter((w, i) => !w.startsWith('--') && !valued.includes(args[i - 1]))

/** Nest one job and describe the result; also the line printed for it. */
function reportJob(job: Job): { report: JobReport; line: string } {
  const loaded = loadJob(job)
  const pieces = loaded.parts.reduce((s, p) => s + p.count, 0)
  const t0 = performance.now()
  let res = nestJob(loaded, improve)
  const seconds = (performance.now() - t0) / 1000
  // Tightening, as the app's "always" runs it: the default amount of work.
  let tightened: JobReport['tightened'] = null
  if (tighten && res.sheetH == null && res.failures.length === 0 && res.placements.length >= 2) {
    const before = measure(loaded, res).consumed
    const ctx = createNestContext(loaded.parts, loaded.opts)!
    const moves = tightenMoves(ctx, res)
    const t1 = performance.now()
    beginTighten(ctx, res, moves)
    const done = runPhase(ctx, moves).done
    res = phaseBest(ctx)
    endPhase(ctx)
    tightened = { moves: done, seconds: (performance.now() - t1) / 1000, before }
  }
  const { mode, box, length, consumed, ideal, utilization } = measure(loaded, res)
  const strip = mode === 'strip'
  const report: JobReport = {
    id: job.id,
    title: job.title,
    kind: job.kind,
    source: manifest.sources[job.source].repo ?? 'this repository',
    license: manifest.sources[job.source].license,
    stock: mode === 'auto' ? 'no sheet' : strip ? `strip ${res.sheetW} wide` : `${res.sheetW} × ${res.sheetH}`,
    mode,
    box,
    tightened,
    gap: loaded.opts.gap,
    rotationStep: loaded.opts.rotationStep,
    partTypes: loaded.parts.length,
    pieces,
    placed: res.placements.length,
    sheets: res.sheets.length,
    utilization,
    length,
    consumed,
    ideal,
    seconds,
    reference: job.reference ?? null,
    warnings: loaded.warnings,
    svg: draw(loaded, res),
  }
  const line =
    `${job.id}: ${report.placed}/${pieces} placed, ` +
      (strip
        ? `length ${length!.toFixed(2)} (no waste: ${report.ideal.toFixed(2)}), `
        : box
          ? `box ${box[0].toFixed(1)} x ${box[1].toFixed(1)} (parts alone: ${report.ideal.toFixed(0)}), `
          : `${report.sheets} sheet(s), ${consumed.toFixed(2)} consumed (no waste: ${report.ideal.toFixed(2)}), `) +
      (tightened ? `tightened from ${tightened.before.toFixed(2)} in ${tightened.seconds.toFixed(1)} s, ` : '') +
      `${(utilization * 100).toFixed(1)} % used, ${seconds.toFixed(1)} s` +
      (report.placed < pieces ? '  << NOT ALL PLACED' : '')
  return { report, line }
}

/** The same in a process of its own. */
function reportJobApart(job: Job): Promise<{ report: JobReport; line: string }> {
  return new Promise((resolve, reject) => {
    const pass = ['--improve', String(improve), ...(tighten ? ['--tighten'] : []), '--job', job.id]
    const child = spawn(process.execPath, [...process.execArgv, process.argv[1], fileURLToPath(import.meta.url), '--', ...pass], { stdio: ['ignore', 'pipe', 'inherit'] })
    const out: Buffer[] = []
    child.stdout.on('data', (d: Buffer) => out.push(d))
    child.on('error', reject)
    child.on('exit', (code) => {
      const found = Buffer.concat(out).toString().split('\n').find((l) => l.startsWith('{"report"'))
      if (code === 0 && found) resolve(JSON.parse(found) as { report: JobReport; line: string })
      else reject(new Error(`job ${job.id} failed (exit ${code})`))
    })
  })
}

if (only1 != null) {
  const job = manifest.jobs.find((j) => j.id === only1)
  if (!job) throw new Error(`no job ${only1}`)
  process.stdout.write(JSON.stringify(reportJob(job)) + '\n', () => process.exit(0))
  await new Promise(() => {})
}

const wanted: Job[] = []
for (const job of manifest.jobs) {
  if (words.length && !words.some((w) => job.id.includes(w))) continue
  if (!jobAvailable(job)) {
    console.log(`${job.id}: files missing, skipped (run: node bench/fetch.mjs)`)
    continue
  }
  wanted.push(job)
}
// Up to `parallel` jobs at a time; the report keeps the manifest's order.
const reports: JobReport[] = new Array(wanted.length)
let next = 0
const worker = async (): Promise<void> => {
  while (next < wanted.length) {
    const k = next++
    const { report, line } = parallel > 1 ? await reportJobApart(wanted[k]) : reportJob(wanted[k])
    reports[k] = report
    console.log(line)
  }
}
await Promise.all(Array.from({ length: parallel }, worker))
const outDir = join(BENCH_DIR, 'out')
mkdirSync(outDir, { recursive: true })
writeFileSync(join(outDir, 'nests.json'), JSON.stringify(reports.map((r) => ({ ...r, improve, tighten }))))
console.log(`\nwrote ${join(outDir, 'nests.json')}`)
