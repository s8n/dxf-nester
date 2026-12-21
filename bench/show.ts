// Nest every benchmark job with the current nester and write the results —
// statistics and a drawing of each nest — to bench/out/nests.json.
//
//   npx vite-node bench/show.ts              all jobs whose files are present
//   npx vite-node bench/show.ts case voron   only jobs whose id contains a word
//   npx vite-node bench/show.ts -- --parallel 8   nest up to 8 jobs at a time, each in its own process
//   npx vite-node bench/show.ts -- --reuse old.json --new   nest only the jobs old.json does not have
//   npx vite-node bench/show.ts -- --reuse old.json strip auto   nest only jobs whose id contains a word
//                                            and take every other job's result from old.json, marked as carried
//                                            over (a job whose definition changed since is nested again)
//   npx vite-node bench/show.ts -- --machine-note "laptop on battery"   with the machine's details
//                                            (recorded with every result), what they cannot tell
//   npx vite-node bench/show.ts -- --tighten then "Tighten the nest" at its default amount of work, where it applies,
//                                            in its 8 runs at once on 8 threads, as the app runs them on its workers
//                                            (strips and jobs without a sheet); each job keeps its figure from before
//
// Uses nest(), the same sequence of passes the app runs, on the same Rust
// engine (one pass after the other, so slower than the app's worker pool).

import { spawn } from 'node:child_process'
import { execSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import { createNestContext, tightenMoves, tightenRuns } from '../src/nest/core'
import type { NestPart, NestResult } from '../src/nest/core'
import { nestJob, BENCH_DIR, jobAvailable, jobFingerprint, loadJob, measure, readManifest } from './lib'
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
  /** The code the result came from (as the app's footer gives it), when it ran, and
   * what it depended on (jobFingerprint); written with the results. */
  version?: string
  ranAt?: string
  fingerprint?: string
  /** Taken from an earlier run (--reuse) rather than nested in this one. */
  carried?: boolean
  /** The machine the job ran on: its times mean little without it. */
  machine?: Machine
}

export interface Machine {
  cpu: string
  /** Logical cores the process could use. */
  cores: number
  memoryGB: number
  os: string
  node: string
  /** What the numbers cannot tell, given with --machine-note (say, a cloud container). */
  note?: string
}

function draw(loaded: LoadedJob, result: NestResult): string {
  const byId = new Map(loaded.parts.map((p) => [p.id, p]))
  const strip = result.sheetH == null
  // Fixed sheets side by side; a strip is turned to run left to right. Without
  // a sheet the outline drawn is the nest's bounding box.
  const sheetW = loaded.opts.sheetWidth == null ? Math.max(result.sheets[0]?.usedW ?? 0, 1e-9) : result.sheetW
  const sheetH = result.sheetH ?? Math.max(...result.sheets.map((sheet) => sheet.usedH), 1e-9)
  const viewW = strip ? sheetH : sheetW
  const viewH = strip ? sheetW : sheetH
  // Sheets in rows of up to three, so a many-sheet job stays readable.
  const cols = strip ? 1 : Math.min(result.sheets.length, 3)
  const pitchX = viewW * 1.04
  const pitchY = viewH * 1.08
  const at = (sheet: number): [number, number] => [(sheet % cols) * pitchX, Math.floor(sheet / cols) * pitchY]
  const digits = Math.max(0, 3 - Math.floor(Math.log10(Math.max(viewW, viewH))))
  const num = (value: number): string => value.toFixed(digits)
  const out: string[] = []
  result.sheets.forEach((_, i) => {
    const [x, y] = at(i)
    out.push(`<rect class="sheet" x="${num(x)}" y="${num(y)}" width="${num(viewW)}" height="${num(viewH)}"/>`)
  })
  for (const placement of result.placements) {
    const part = byId.get(placement.partId) as NestPart
    const cos = Math.cos(placement.theta)
    const sin = Math.sin(placement.theta)
    const [originX, originY] = at(placement.sheet)
    const path = (pts: { x: number; y: number }[], close: boolean): string => {
      const pathData = pts
        .map((p, k) => {
          const mirroredX = placement.mirror ? -p.x : p.x
          const x = mirroredX * cos - p.y * sin + placement.tx
          const y = mirroredX * sin + p.y * cos + placement.ty
          // y up; a strip is drawn with its length along x.
          return `${k ? 'L' : 'M'}${num(strip ? originX + y : originX + x)} ${num(strip ? x : originY + viewH - y)}`
        })
        .join('')
      return close ? pathData + 'Z' : pathData
    }
    const hue = (placement.partId * 137.508) % 360
    if (part.rings.length) {
      out.push(`<path class="part" style="--h:${hue.toFixed(0)}" d="${part.rings.map((ring) => path(ring, true)).join('')}"/>`)
    }
    if (part.opens.length) {
      out.push(`<path class="open" style="--h:${hue.toFixed(0)}" d="${part.opens.map((open) => path(open, false)).join('')}"/>`)
    }
  }
  const rows = Math.ceil(result.sheets.length / cols)
  const totalW = (cols - 1) * pitchX + viewW
  const totalH = (rows - 1) * pitchY + viewH
  return `<svg viewBox="0 0 ${num(totalW)} ${num(totalH)}" preserveAspectRatio="xMidYMid meet">${out.join('')}</svg>`
}

// The code the nests came from, as the app's footer names it (vite.config.ts):
// v<commit date, UTC>-<short hash>, "+" with uncommitted changes. Read before
// any nesting: a commit made while the jobs run is not what they ran on.
function codeVersion(): string {
  const git = (args: string): string => execSync(`git ${args}`, { encoding: 'utf8', env: { ...process.env, TZ: 'UTC' } }).trim()
  try {
    const stamp = git('log -1 --date=format-local:%Y%m%d%H%M --format=%cd')
    const hash = git('rev-parse --short=7 HEAD')
    const dirty = git('status --porcelain --untracked-files=no') !== ''
    return `v${stamp}-${hash}${dirty ? '+' : ''}`
  } catch {
    return 'dev'
  }
}
const version = codeVersion()
const manifest = readManifest()
const args = process.argv.slice(2)
// --improve N: extra "keep improving" layouts per job (default: the app's 200; 0 = first nest only).
const improveAt = args.indexOf('--improve')
const improve = improveAt >= 0 ? Math.max(0, parseInt(args[improveAt + 1] ?? '', 10) || 0) : 200
const tighten = args.includes('--tighten')
// --parallel N: up to N jobs at a time, each in a process of its own (this script again, with --job).
const flagValue = (name: string): string | null => (args.indexOf(name) >= 0 ? (args[args.indexOf(name) + 1] ?? '') : null)
const parallel = Math.max(1, parseInt(flagValue('--parallel') ?? '1', 10) || 1)
const only1 = flagValue('--job')
const valued = ['--improve', '--parallel', '--job', '--reuse', '--machine-note']
// --reuse FILE: results of an earlier run (its nests.json) to take every job from
// that is not nested again; --new: nest the jobs FILE does not have.
const reuseFile = flagValue('--reuse')
const onlyNew = args.includes('--new')
const fingerprintOf = (job: Job): string => jobFingerprint(job, manifest, { improve, tighten })
const words = args.filter((arg, i) => !arg.startsWith('--') && !valued.includes(args[i - 1]))

/** One tightening run on a thread of its own (bench/tighten-worker.mjs). */
function tightenRunApart(loaded: LoadedJob, from: NestResult, moves: number, seed: number): Promise<{ best: NestResult; done: number }> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./tighten-worker.mjs', import.meta.url), {
      workerData: { parts: loaded.parts, opts: loaded.opts, from, moves, seed },
    })
    worker.once('message', resolve)
    worker.once('error', reject)
    worker.once('exit', (code) => code !== 0 && reject(new Error(`tightening run ${seed} stopped (exit ${code})`)))
  })
}

/** Nest one job and describe the result; also the line printed for it. */
async function reportJob(job: Job): Promise<{ report: JobReport; line: string }> {
  const loaded = loadJob(job)
  const pieces = loaded.parts.reduce((sum, p) => sum + p.count, 0)
  const start = performance.now()
  let result = nestJob(loaded, improve)
  const seconds = (performance.now() - start) / 1000
  // Tightening, as the app's "always" runs it: the default amount of work, in
  // tightenRuns() runs with their own seeds, each on a thread of its own as
  // the app gives each a worker, keeping the best (of equals, the lowest seed).
  let tightened: JobReport['tightened'] = null
  if (tighten && result.sheetH == null && result.failures.length === 0 && result.placements.length >= 2) {
    const before = measure(loaded, result).consumed
    const ctx = createNestContext(loaded.parts, loaded.opts)!
    const moves = tightenMoves(ctx, result)
    const tightenStart = performance.now()
    const size = (nest: typeof result): number =>
      loaded.opts.sheetWidth != null ? nest.sheets[0].usedH : nest.sheets[0].usedW * nest.sheets[0].usedH
    const from = result
    const runs = await Promise.all(Array.from({ length: tightenRuns() }, (_, seed) => tightenRunApart(loaded, from, moves, seed)))
    let done = 0
    for (const run of runs) {
      done += run.done
      if (size(run.best) < size(result)) result = run.best
    }
    tightened = { moves: done, seconds: (performance.now() - tightenStart) / 1000, before }
  }
  const { mode, box, length, consumed, ideal, utilization } = measure(loaded, result)
  const strip = mode === 'strip'
  const report: JobReport = {
    id: job.id,
    title: job.title,
    kind: job.kind,
    source: manifest.sources[job.source].repo ?? 'this repository',
    license: manifest.sources[job.source].license,
    stock: mode === 'auto' ? 'no sheet' : strip ? `strip ${result.sheetW} wide` : `${result.sheetW} × ${result.sheetH}`,
    mode,
    box,
    tightened,
    gap: loaded.opts.gap,
    rotationStep: loaded.opts.rotationStep,
    partTypes: loaded.parts.length,
    pieces,
    placed: result.placements.length,
    sheets: result.sheets.length,
    utilization,
    length,
    consumed,
    ideal,
    seconds,
    reference: job.reference ?? null,
    warnings: loaded.warnings,
    svg: draw(loaded, result),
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
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk))
    child.on('error', reject)
    child.on('exit', (code) => {
      const found = Buffer.concat(out).toString().split('\n').find((outputLine) => outputLine.startsWith('{"report"'))
      if (code === 0 && found) resolve(JSON.parse(found) as { report: JobReport; line: string })
      else reject(new Error(`job ${job.id} failed (exit ${code})`))
    })
  })
}

if (only1 != null) {
  const job = manifest.jobs.find((j) => j.id === only1)
  if (!job) throw new Error(`no job ${only1}`)
  process.stdout.write(JSON.stringify(await reportJob(job)) + '\n', () => process.exit(0))
  await new Promise(() => {})
}

// Without --reuse: the jobs named (all if none). With it: every job, those named
// (or new, with --new) nested now and the rest taken from the earlier run where
// its result is still valid.
const earlier = new Map<string, JobReport>()
if (reuseFile != null) for (const report of JSON.parse(readFileSync(reuseFile, 'utf8')) as JobReport[]) earlier.set(report.id, report)
const named = (job: Job): boolean => words.some((word) => job.id.includes(word))
const slots: { job: Job; report?: JobReport }[] = []
for (const job of manifest.jobs) {
  if (reuseFile == null && words.length && !named(job)) continue
  if (!jobAvailable(job)) {
    console.log(`${job.id}: files missing, skipped (run: node bench/fetch.mjs)`)
    continue
  }
  const before = earlier.get(job.id)
  const again = reuseFile == null || named(job) || (onlyNew && !before)
  if (!again && before && before.fingerprint === fingerprintOf(job)) {
    // The figures stay as they were; the labels follow the manifest as it is now.
    const source = manifest.sources[job.source]
    slots.push({ job, report: { ...before, title: job.title, kind: job.kind, source: source.repo ?? 'this repository', license: source.license, carried: true } })
  } else {
    if (!again) console.log(`${job.id}: ${before ? 'changed since the earlier run' : 'not in the earlier run'}, nested again`)
    slots.push({ job })
  }
}
const wanted = slots.filter((slot) => !slot.report)
console.log(`${wanted.length} jobs to nest${reuseFile != null ? `, ${slots.length - wanted.length} carried over from ${reuseFile}` : ''}`)
// Up to `parallel` jobs at a time; the report keeps the manifest's order.
let next = 0
const worker = async (): Promise<void> => {
  while (next < wanted.length) {
    const slot = wanted[next++]
    const { report, line } = parallel > 1 ? await reportJobApart(slot.job) : await reportJob(slot.job)
    slot.report = { ...report, fingerprint: fingerprintOf(slot.job) }
    console.log(line)
  }
}
await Promise.all(Array.from({ length: parallel }, worker))
const outDir = join(BENCH_DIR, 'out')
mkdirSync(outDir, { recursive: true })
const ranAt = new Date().toISOString()
const note = flagValue('--machine-note')
const machine: Machine = {
  cpu: os.cpus()[0]?.model.replace(/\s+/g, ' ').trim() ?? 'unknown',
  cores: os.availableParallelism?.() ?? os.cpus().length,
  memoryGB: Math.round(os.totalmem() / 2 ** 30),
  os: `${os.type()} ${os.release()} ${os.arch()}`,
  node: process.version,
  ...(note ? { note } : {}),
}
const reports = slots.map((slot) => (slot.report!.carried ? slot.report! : { ...slot.report!, improve, tighten, version, ranAt, machine }))
writeFileSync(join(outDir, 'nests.json'), JSON.stringify(reports))
console.log(`\nwrote ${join(outDir, 'nests.json')}`)
// --pages: then draw the two pages from it (bench/report.mjs).
if (args.includes('--pages')) execSync(`"${process.execPath}" ${JSON.stringify(join(BENCH_DIR, 'report.mjs'))}`, { stdio: 'inherit' })
